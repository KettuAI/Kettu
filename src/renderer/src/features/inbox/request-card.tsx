// Floating Request Card popover opened from the Request Bar.
// One blocking request at a time with Previous/Next paging, 4-second Undo bar,
// destructive permission safeguards, numbered question/decision keys (1-9), and
// reuse of existing thread answering helpers.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Alert02Icon,
  ArrowExpand01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  ArrowUpRight01Icon,
  Cancel01Icon,
  CommandLineIcon,
  Delete02Icon,
  Edit02Icon,
  File01Icon,
  FlowIcon,
  HelpCircleIcon,
  InformationCircleIcon,
  Tick02Icon,
  TickDouble02Icon,
  ViewIcon,
} from '@hugeicons/core-free-icons'
import type { IconSvgElement } from '@hugeicons/react'
import { useTranslation } from 'react-i18next'
import { createImeCompositionGuard, shouldSubmitOnEnterKeyDown } from '@shared/ime-guard'
import {
  KETTU_ALLOW_BOT_MCP_OPTION_ID,
  KETTU_ALLOW_SESSION_OPTION_ID,
} from '@shared/permission-modes'
import { type PermissionOption, type ToolEntry, type ToolKind } from '@shared/thread'
import { Icon } from '@renderer/components/affect/app-shell'
import { ProtectedSurface } from '@renderer/components/ui/protected-surface'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { DecisionPreviewMedia } from '@renderer/features/session/decision/decision-preview'
import { Entry } from '@renderer/features/session/entries/entry'
import {
  answeredBy,
  codeSpans,
  labelText,
  respondToPermission,
  respondToQuestions,
  toolLabel,
} from '@renderer/features/session/entries/helpers'
import { isCommandEcho } from '@renderer/features/session/entries/shell'
import { WorkflowSuggestionCard } from '@renderer/features/session/entries/suggestion-card'
import { ContentBlock } from '@renderer/features/session/entries/tool-parts'
import { CancelTaskDialog } from '@renderer/features/tasks/task-menu'
import { basename } from '@renderer/lib/format'
import { errorCode, errorMessage, host } from '@renderer/lib/host'
import { hostPath } from '@renderer/lib/host-paths'
import { formatShortcut } from '@renderer/lib/platform'
import { rowGlide } from '@renderer/lib/row-glide'
import { agentName } from '@renderer/stores/agents'
import { useBotsStore } from '@renderer/stores/bots'
import { useOtherHosts } from '@renderer/stores/hosts'
import { focusSession, registerLiveViewer, useThreadsStore } from '@renderer/stores/threads'
import { useHostName } from '@renderer/stores/window-host'
import { useSuggestionsStore } from '@renderer/stores/workflow-suggestions'
import { InboxIdentityMark } from './inbox-mark'
import { useInboxUiStore } from './inbox-store'
import { ignoreRepeatClick } from './repeat-click'
import { sendInboxNote } from './send-note'
import {
  clearOptimisticRequest,
  dismissStaleRequest,
  markRequestAnsweredOptimistic,
  openRequestSession,
  refreshSessionRequests,
} from './use-requests'
import type { InboxEntryItem, InboxRequestItem, InboxTaskItem } from './requests-model'
import './request-card-more.css'

const OPTS_GLIDE = rowGlide('.k-ib-opt', '[data-picked]')
const ROWS_GLIDE = rowGlide('.k-ib-att')
const UNDO_DURATION_MS = 4_000

export interface RequestUndoRecord {
  key: string
  sessionId: string
  entryId: string | null
  isDecision: boolean
  title: string
  label: string
  /** Optional in-flight RPC promise so clicking Undo waits for the answer call to settle first. */
  settlePromise?: Promise<unknown>
}

type UndoRecord = RequestUndoRecord

function plainOptionName(name: string): string {
  return codeSpans(name)
    .map((part) => part.text)
    .join('')
}

function splitRecommendedOption(label: string): { text: string; recommended: boolean } {
  const match = /\s*\((recommended)\)\s*$/i.exec(label)
  if (!match) return { text: label, recommended: false }
  return { text: label.slice(0, match.index).trim(), recommended: true }
}

function toolKindLabel(
  kind: ToolKind,
  t: ReturnType<typeof useTranslation<'overview'>>['t'],
): string {
  switch (kind) {
    case 'execute':
      return t('inbox.requests.toolKind.execute')
    case 'edit':
      return t('inbox.requests.toolKind.edit')
    case 'move':
      return t('inbox.requests.toolKind.move')
    case 'delete':
      return t('inbox.requests.toolKind.delete')
    case 'read':
      return t('inbox.requests.toolKind.read')
    case 'search':
      return t('inbox.requests.toolKind.search')
    default:
      return t('inbox.requests.toolKind.other')
  }
}

function toolIconOf(kind: ToolKind): IconSvgElement {
  switch (kind) {
    case 'execute':
      return CommandLineIcon
    case 'delete':
      return Delete02Icon
    case 'edit':
    case 'move':
      return Edit02Icon
    case 'read':
    case 'search':
      return File01Icon
    default:
      return InformationCircleIcon
  }
}

export function RequestCard({
  requests,
  anchorRef,
  inboxOnlyCount = 0,
  onOpenInbox,
}: {
  requests: readonly InboxRequestItem[]
  anchorRef: React.RefObject<HTMLButtonElement | null>
  inboxOnlyCount?: number
  onOpenInbox?: () => void
}) {
  const { t } = useTranslation('overview')
  const { t: ts } = useTranslation('session')
  const hostName = useHostName()
  const otherHosts = useOtherHosts()
  const botsById = useBotsStore((s) => s.byId)

  const open = useInboxUiStore((s) => s.requestCardOpen)
  const activeKey = useInboxUiStore((s) => s.activeRequestKey)
  const setActiveKey = useInboxUiStore((s) => s.setActiveRequestKey)
  const setHasUndo = useInboxUiStore((s) => s.setRequestCardHasUndo)
  const closeCard = useInboxUiStore((s) => s.closeRequestCard)
  const openDecisionCompare = useInboxUiStore((s) => s.openDecisionCompare)

  const [lastAnswered, setLastAnswered] = useState<UndoRecord | null>(null)
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const popRef = useRef<HTMLElement>(null)
  const [pos, setPos] = useState<{ left: number; bottom: number }>({ left: 65, bottom: 72 })

  const clearUndo = useCallback(() => {
    if (undoTimerRef.current !== null) {
      clearTimeout(undoTimerRef.current)
      undoTimerRef.current = null
    }
    setLastAnswered(null)
    setHasUndo(false)
  }, [setHasUndo])

  useEffect(() => () => clearUndo(), [clearUndo])

  // Position popover directly above the Request Bar button, staying inside the viewport.
  useLayoutEffect(() => {
    if (!open && !lastAnswered) return
    const update = () => {
      const rect = anchorRef.current?.getBoundingClientRect()
      if (!rect) return
      const width = Math.min(440, window.innerWidth - 24)
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12))
      const bottom = Math.max(16, window.innerHeight - rect.top + 8)
      setPos({ left, bottom })
    }
    update()
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [open, lastAnswered, anchorRef, requests.length])

  const currentIndex = useMemo(() => {
    if (requests.length === 0) return -1
    if (activeKey) {
      const idx = requests.findIndex((r) => r.key === activeKey)
      if (idx >= 0) return idx
    }
    return 0
  }, [requests, activeKey])

  const current = currentIndex >= 0 ? requests[currentIndex]! : null

  useLayoutEffect(() => {
    if (popRef.current) popRef.current.scrollTop = 0
  }, [current?.key])

  // Close when no requests and no undo bar remain.
  useEffect(() => {
    if (open && !current && !lastAnswered) {
      closeCard()
    }
  }, [open, current, lastAnswered, closeCard])

  // Escape and outside pointer-down close the request card.
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229) {
        if (document.querySelector('[role="alertdialog"], [data-slot="alert-dialog-overlay"]')) {
          return
        }
        event.preventDefault()
        closeCard()
      }
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null
      if (!target) return
      if (popRef.current?.contains(target)) return
      if (anchorRef.current?.contains(target)) return
      if (
        target instanceof Element &&
        target.closest(
          '[data-kettu-region="decision-enlarge"], [role="menu"], [role="listbox"], [role="alertdialog"], [data-slot="alert-dialog-overlay"]',
        )
      ) {
        return
      }
      closeCard()
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [open, closeCard, anchorRef])

  const recordAnswered = useCallback(
    (record: UndoRecord) => {
      if (undoTimerRef.current !== null) clearTimeout(undoTimerRef.current)
      setLastAnswered(record)
      setHasUndo(true)
      // Advance immediately to the next request in the list.
      const idx = requests.findIndex((r) => r.key === record.key)
      const next = requests[idx + 1] ?? requests[idx - 1] ?? null
      setActiveKey(next && next.key !== record.key ? next.key : null)
      undoTimerRef.current = setTimeout(() => {
        undoTimerRef.current = null
        setLastAnswered(null)
        setHasUndo(false)
      }, UNDO_DURATION_MS)
    },
    [requests, setActiveKey, setHasUndo],
  )

  const handleAnswerFailed = useCallback(
    (requestKey: string) => {
      setLastAnswered((prev) => {
        if (prev?.key !== requestKey) return prev
        if (undoTimerRef.current !== null) {
          clearTimeout(undoTimerRef.current)
          undoTimerRef.current = null
        }
        setHasUndo(false)
        return null
      })
    },
    [setHasUndo],
  )

  const handleUndo = useCallback(async () => {
    if (!lastAnswered) return
    const rec = lastAnswered
    clearUndo()
    if (rec.settlePromise) {
      try {
        await rec.settlePromise
      } catch {
        // Original answer failed; EntryRequestBody already surfaced the error and restored Waiting.
        return
      }
    }
    try {
      if (rec.isDecision && rec.entryId) {
        clearOptimisticRequest(rec.key)
        await host('decisions.undo', { sessionId: rec.sessionId, entryId: rec.entryId })
        refreshSessionRequests(rec.sessionId)
        setActiveKey(rec.key)
        return
      }
      await sendInboxNote(rec.sessionId, t('inbox.requests.undoPrompt'))
      toast(t('inbox.requests.undoneToast'))
    } catch (caught) {
      toast(errorMessage(caught), undefined, { tone: 'warning' })
    }
  }, [lastAnswered, clearUndo, setActiveKey, t])

  if (!open && !lastAnswered) return null
  if (!current && !lastAnswered) return null

  const undoStrip = lastAnswered ? (
    <div className="k-ib-last" role="status" onClickCapture={ignoreRepeatClick}>
      <span className="k-ib-last__icon" aria-hidden="true">
        <Icon icon={Tick02Icon} size={14} stroke={2.2} />
      </span>
      <span className="k-ib-last__title" dir="auto">
        {lastAnswered.title}
      </span>
      <span className="max-w-1/2 shrink-0 truncate" dir="auto">
        {lastAnswered.label}
      </span>
      <button type="button" className="k-ib-last__undo" onClick={() => void handleUndo()}>
        {t('inbox.actions.undo')}
      </button>
    </div>
  ) : null

  if (!current || !open) {
    return createPortal(
      <section
        ref={popRef}
        className="k-ib-pop k-ib-pop--end"
        style={{ left: pos.left, bottom: pos.bottom }}
        role="status"
      >
        {undoStrip}
      </section>,
      document.body,
    )
  }

  const project =
    current.source === 'task'
      ? basename(hostPath(current.projectPath))
      : current.summary.scratch
        ? ''
        : basename(hostPath(current.projectPath))
  const hostLabel =
    otherHosts.length > 0 || current.hostId !== null ? hostName(current.hostId) : null
  const contextLine = [project, hostLabel].filter(Boolean).join(', ')
  const bot =
    current.source !== 'task' && current.summary.bot?.botId
      ? (botsById[current.summary.bot.botId] ?? null)
      : null

  const stepPage = (delta: number) => {
    if (requests.length <= 1) return
    const nextIdx = (currentIndex + delta + requests.length) % requests.length
    setActiveKey(requests[nextIdx]!.key)
  }

  return createPortal(
    <section
      ref={popRef}
      className="k-ib-pop"
      style={{
        left: pos.left,
        bottom: pos.bottom,
        maxHeight: `calc(100dvh - ${pos.bottom}px - max(16px, calc(var(--title-row) + 4px)))`,
      }}
      role="dialog"
      aria-label={t('inbox.requests.dialogLabel')}
      data-kettu-region="request-card"
    >
      <header className="k-ib-pop__head">
        <span className="k-ib-who k-ib-who--sm">
          {current.source === 'task' ? (
            <Icon icon={FlowIcon} size={17} />
          ) : (
            <InboxIdentityMark
              agentId={current.agentId}
              bot={bot}
              size={18}
              botSize={22}
              hostId={current.agentHostId}
            />
          )}
        </span>
        <span className="k-ib-pop__meta">
          <span className="k-ib-pop__title" dir="auto">
            {current.subtitleSession}
          </span>
          {contextLine && (
            <span className="k-ib-pop__sub" dir="auto">
              {contextLine}
            </span>
          )}
        </span>
        {requests.length > 1 && (
          <span className="k-ib-pop__nav">
            <button
              type="button"
              className="k-ib-pop__icon-btn"
              aria-label={t('inbox.requests.previous')}
              onClick={() => stepPage(-1)}
            >
              <Icon icon={ArrowLeft01Icon} size={14} stroke={2} />
            </button>
            <span>
              {t('inbox.requests.pager', { current: currentIndex + 1, total: requests.length })}
            </span>
            <button
              type="button"
              className="k-ib-pop__icon-btn"
              aria-label={t('inbox.requests.next')}
              onClick={() => stepPage(1)}
            >
              <Icon icon={ArrowRight01Icon} size={14} stroke={2} />
            </button>
          </span>
        )}
        <button
          type="button"
          className="k-ib-pop__icon-btn k-ib-pop__icon-btn--close"
          aria-label={t('inbox.actions.close')}
          onClick={closeCard}
        >
          <Icon icon={Cancel01Icon} size={15} stroke={1.9} />
        </button>
      </header>

      <RequestCardBody
        key={current.key}
        item={current}
        ts={ts}
        onAnswered={recordAnswered}
        onAnswerFailed={handleAnswerFailed}
        onEnlargeDecision={(sessionId, entryId) => openDecisionCompare(sessionId, entryId)}
        onClose={closeCard}
      />

      {inboxOnlyCount > 0 && onOpenInbox && (
        <button
          type="button"
          className="k-ib-pop__more"
          data-has-undo={lastAnswered ? '' : undefined}
          data-kettu-region="request-card-more-in-inbox"
          onClick={onOpenInbox}
        >
          <span>{t('inbox.requests.moreInInbox', { count: inboxOnlyCount })}</span>
          <Icon icon={ArrowRight01Icon} size={14} stroke={1.9} />
        </button>
      )}

      {undoStrip}
    </section>,
    document.body,
  )
}

export function RequestCardBody({
  item,
  ts,
  onAnswered,
  onAnswerFailed,
  onEnlargeDecision,
  onClose,
}: {
  item: InboxRequestItem
  ts: ReturnType<typeof useTranslation<'session'>>['t']
  onAnswered: (record: UndoRecord) => void
  onAnswerFailed?: (requestKey: string) => void
  onEnlargeDecision: (sessionId: string, entryId: string) => void
  onClose: () => void
}) {
  if (item.source === 'loading') {
    return (
      <div className="flex flex-col gap-2 py-2" aria-busy="true">
        <Skeleton className="h-4 w-48" />
        <Skeleton className="h-12 w-full" />
      </div>
    )
  }

  if (item.source === 'task') {
    return <TaskRequestBody item={item} onClose={onClose} />
  }

  if (item.source === 'suggestion') {
    const live = useSuggestionsStore.getState().byId[item.suggestion.id] ?? item.suggestion
    const displayAgent = agentName(item.agentId, item.agentHostId)
    return (
      <div className="ks-thread" onClickCapture={ignoreRepeatClick}>
        <WorkflowSuggestionCard card={live} hostId={item.hostId} agent={displayAgent} />
      </div>
    )
  }

  return (
    <div className="contents" onClickCapture={ignoreRepeatClick}>
      <EntryRequestBody
        item={item}
        ts={ts}
        onAnswered={onAnswered}
        onAnswerFailed={onAnswerFailed}
        onEnlargeDecision={onEnlargeDecision}
        onClose={onClose}
      />
    </div>
  )
}

function TaskRequestBody({ item, onClose }: { item: InboxTaskItem; onClose: () => void }) {
  const { t } = useTranslation(['overview', 'tasks'])
  const [stopping, setStopping] = useState(false)
  const question = item.task.steps.find((s) => s.question)?.question
  return (
    <div onClickCapture={ignoreRepeatClick}>
      <div className="k-ib-ask">
        <div className="k-ib-ask__top">
          <span className="k-ib-ask__icon">
            <Icon icon={FlowIcon} size={16} stroke={1.7} />
          </span>
          <span className="k-ib-ask__label" dir="auto">
            {item.title}
          </span>
        </div>
        {question && (
          <p className="k-ib-note" dir="auto">
            {question}
          </p>
        )}
      </div>
      <footer className="k-ib-pop__foot">
        {item.task.status === 'running' && (
          <button type="button" className="k-ib-btn" onClick={() => setStopping(true)}>
            {t('tasks:stepTray.stopWorkflow')}
          </button>
        )}
        <span className="flex-1" />
        <button
          type="button"
          className="k-ib-btn"
          data-kind="main"
          onClick={() => {
            onClose()
            openRequestSession(item)
          }}
        >
          {t('inbox.requests.openTask')}
        </button>
      </footer>
      <CancelTaskDialog
        task={item.task}
        open={stopping}
        onOpenChange={setStopping}
        onCancelled={onClose}
      />
    </div>
  )
}

export function EntryRequestBody({
  item,
  ts,
  omitQuestionHeading = false,
  preferToolNameHeading = false,
  onAnswered,
  onAnswerFailed,
  onEnlargeDecision,
  onClose,
}: {
  item: InboxEntryItem
  ts: ReturnType<typeof useTranslation<'session'>>['t']
  omitQuestionHeading?: boolean
  preferToolNameHeading?: boolean
  onAnswered: (record: UndoRecord) => void
  onAnswerFailed?: (requestKey: string) => void
  onEnlargeDecision: (sessionId: string, entryId: string) => void
  onClose: () => void
}) {
  const { t } = useTranslation('overview')
  const replica = useThreadsStore((s) => s.replicas[item.sessionId])
  const liveEntry = replica?.state?.byId[item.entryId] ?? item.entry
  const [busy, setBusy] = useState(false)
  const [ownText, setOwnText] = useState('')
  const [ime] = useState(createImeCompositionGuard)
  const ownInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    void focusSession(item.sessionId)
    return registerLiveViewer(item.sessionId)
  }, [item.sessionId])

  const toolLike =
    liveEntry.kind === 'tool' || liveEntry.kind === 'bot_work_request' ? liveEntry : null
  const permission = toolLike?.permission ?? null

  // 1. Plain Permission (safe / risky / destructive)
  const isPermission =
    item.requestKind === 'permission' &&
    permission !== null &&
    !permission.plan &&
    !permission.elicitation &&
    !permission.questions

  // 2. Question
  const isQuestion = item.requestKind === 'question' && Boolean(permission?.questions?.length)

  // 3. Decision / Pick
  const decisionEntry = liveEntry.kind === 'decision' ? liveEntry : null

  // 4. Plan
  const isPlan = item.requestKind === 'plan' && Boolean(permission?.plan)

  const handleSubmitError = (caught: unknown) => {
    if (answeredBy(caught) !== undefined || errorCode(caught) === 'not_found') {
      dismissStaleRequest(item.sessionId, item.entryId)
      if (answeredBy(caught) === undefined) {
        toast(errorMessage(caught))
      }
      return
    }
    toast(errorMessage(caught), undefined, { tone: 'warning' })
  }

  const submitPermission = async (option: PermissionOption, label: string) => {
    if (!permission || busy) return
    setBusy(true)
    markRequestAnsweredOptimistic(item.sessionId, item.key, item.entryId)
    const rpcPromise = respondToPermission(item.sessionId, permission.requestId, option.id)
    onAnswered({
      key: item.key,
      sessionId: item.sessionId,
      entryId: item.entryId,
      isDecision: false,
      title: item.subtitleSession,
      label,
      settlePromise: rpcPromise,
    })
    try {
      await rpcPromise
      refreshSessionRequests(item.sessionId)
    } catch (caught) {
      clearOptimisticRequest(item.key)
      onAnswerFailed?.(item.key)
      handleSubmitError(caught)
    } finally {
      setBusy(false)
    }
  }

  const submitSingleQuestionChoice = async (choiceIndex: number | null, answerText: string) => {
    if (!permission?.questions || busy) return
    setBusy(true)
    markRequestAnsweredOptimistic(item.sessionId, item.key, item.entryId)
    const rpcPromise = respondToQuestions(item.sessionId, permission.requestId, [
      choiceIndex !== null
        ? { question: 0, choices: [choiceIndex] }
        : { question: 0, choices: [], text: answerText },
    ])
    onAnswered({
      key: item.key,
      sessionId: item.sessionId,
      entryId: item.entryId,
      isDecision: false,
      title: item.subtitleSession,
      label: answerText,
      settlePromise: rpcPromise,
    })
    try {
      await rpcPromise
      refreshSessionRequests(item.sessionId)
    } catch (caught) {
      clearOptimisticRequest(item.key)
      onAnswerFailed?.(item.key)
      handleSubmitError(caught)
    } finally {
      setBusy(false)
    }
  }

  const submitDecisionPick = async (optionId: string, label: string) => {
    if (!decisionEntry || busy) return
    setBusy(true)
    markRequestAnsweredOptimistic(item.sessionId, item.key, decisionEntry.id)
    const rpcPromise = host('decisions.answer', {
      sessionId: item.sessionId,
      entryId: decisionEntry.id,
      kind: 'pick',
      optionId,
    })
    onAnswered({
      key: item.key,
      sessionId: item.sessionId,
      entryId: decisionEntry.id,
      isDecision: true,
      title: item.subtitleSession,
      label,
      settlePromise: rpcPromise,
    })
    try {
      await rpcPromise
      refreshSessionRequests(item.sessionId)
    } catch (caught) {
      clearOptimisticRequest(item.key)
      onAnswerFailed?.(item.key)
      handleSubmitError(caught)
    } finally {
      setBusy(false)
    }
  }

  // Keyboard shortcuts for Question (1-9) and Decision (1-4) and Destructive (Mod+Enter).
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229) {
        return
      }
      const target = event.target as HTMLElement | null
      const typing =
        target?.tagName === 'INPUT' ||
        target?.tagName === 'TEXTAREA' ||
        Boolean(target?.isContentEditable)

      // Destructive permissions: Cmd/Ctrl+Enter allows once; bare Enter does nothing.
      if (isPermission && permission && item.risk === 'destructive') {
        if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !busy) {
          const allowOnce = permission.options.find((o) => o.kind === 'allow_once')
          if (allowOnce) {
            event.preventDefault()
            void submitPermission(allowOnce, t('inbox.requests.allowedOnce'))
          }
        }
        return
      }

      if (typing || event.metaKey || event.ctrlKey || event.altKey) return

      if (isQuestion && permission?.questions && permission.questions.length === 1 && !busy) {
        const q = permission.questions[0]!
        if (!q.multiSelect && !q.secret && /^[1-9]$/.test(event.key)) {
          const idx = Number(event.key) - 1
          if (idx < q.options.length) {
            event.preventDefault()
            void submitSingleQuestionChoice(idx, q.options[idx]!.label)
          } else if (idx === q.options.length && (q.allowsText || q.options.length === 0)) {
            event.preventDefault()
            ownInputRef.current?.focus()
          }
        }
        return
      }

      if (decisionEntry && decisionEntry.status === 'waiting' && !busy) {
        if (/^[1-9]$/.test(event.key)) {
          const opt = decisionEntry.options[Number(event.key) - 1]
          if (opt) {
            event.preventDefault()
            void submitDecisionPick(opt.id, opt.label)
          }
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  })

  // ---- 1. Plain Permission ----
  if (isPermission && toolLike && permission) {
    const isDestructive = item.risk === 'destructive'
    const isRisky = item.risk === 'risky'
    const options = permission.options
    const allowOnce =
      options.find((o) => o.kind === 'allow_once') ??
      options.find((o) => o.kind === 'allow_always' && !isDestructive) ??
      options[0] ??
      null
    const denyOption =
      options.find((o) => o.kind === 'reject_once') ??
      options.find((o) => o.kind === 'reject_always') ??
      null
    const alwaysOption = !isDestructive
      ? (options.find(
          (o) =>
            o !== allowOnce &&
            o !== denyOption &&
            (o.id === KETTU_ALLOW_SESSION_OPTION_ID ||
              o.id === KETTU_ALLOW_BOT_MCP_OPTION_ID ||
              o.kind === 'allow_always'),
        ) ?? null)
      : null

    const syntheticTool: Pick<ToolEntry, 'toolKind' | 'title' | 'locations' | 'rawInput'> = {
      toolKind: toolLike.toolKind,
      title: toolLike.kind === 'tool' ? toolLike.title : toolLike.toolTitle,
      locations: toolLike.locations,
      rawInput: toolLike.rawInput,
    }
    const label = toolLabel(syntheticTool, item.projectPath)
    const command = label.kind === 'command' ? label.target : null
    const desc = (toolLike.kind === 'tool' ? toolLike.description : toolLike.reason)?.trim()
    const inlineCmd = Boolean(
      !preferToolNameHeading &&
      command &&
      !desc &&
      !command.includes('\n') &&
      command.length <= 140,
    )
    const headline =
      label.kind === 'command'
        ? desc || (inlineCmd ? labelText(label) : toolKindLabel(toolLike.toolKind, t))
        : labelText(label)
    const reason =
      permission.reason ??
      (label.kind !== 'command'
        ? toolLike.kind === 'tool'
          ? toolLike.description
          : toolLike.reason
        : undefined)
    const extraContent =
      toolLike.kind === 'tool'
        ? toolLike.content.filter((c) => !(command && isCommandEcho(c, command)))
        : []

    const alwaysLabel = alwaysOption
      ? alwaysOption.id === KETTU_ALLOW_SESSION_OPTION_ID
        ? t('inbox.requests.allowSession')
        : alwaysOption.id === KETTU_ALLOW_BOT_MCP_OPTION_ID
          ? ts('permission.card.allowBotMcp')
          : plainOptionName(alwaysOption.name) || t('inbox.requests.allowAlways')
      : null

    const allowOnceLabel =
      allowOnce?.kind === 'allow_once'
        ? t('inbox.requests.allowOnce')
        : allowOnce
          ? plainOptionName(allowOnce.name)
          : t('inbox.requests.allowOnce')

    return (
      <ProtectedSurface surface="permission" scope="plain" elevated>
        <div className="k-ib-ask">
          <div className="k-ib-ask__top">
            <span className="k-ib-ask__icon" aria-hidden="true">
              <Icon icon={toolIconOf(toolLike.toolKind)} size={16} stroke={1.7} />
            </span>
            <span
              className="k-ib-ask__label"
              data-inline-cmd={inlineCmd ? '' : undefined}
              dir="auto"
            >
              {preferToolNameHeading ? toolKindLabel(toolLike.toolKind, t) : headline || item.title}
            </span>
            {(isRisky || isDestructive) && (
              <em className="k-ib-ask__risk" data-level={isDestructive ? 'destructive' : 'risky'}>
                {isDestructive ? t('inbox.requests.destructive') : t('inbox.requests.risky')}
              </em>
            )}
          </div>

          {command && !inlineCmd && (
            <code className="k-ib-ask__code" data-selectable="">
              {command}
            </code>
          )}

          {extraContent.length > 0 && (
            <div className="mt-2 max-h-40 overflow-y-auto">
              {extraContent.map((content, idx) => (
                <ContentBlock
                  key={idx}
                  sessionId={item.sessionId}
                  entryId={item.entryId}
                  index={idx}
                  content={content}
                  projectPath={item.projectPath}
                />
              ))}
            </div>
          )}

          {reason && (
            <p
              className="k-ib-note"
              data-tone={isDestructive ? 'danger' : isRisky ? 'warn' : undefined}
              dir="auto"
            >
              <Icon icon={isDestructive ? Alert02Icon : ViewIcon} size={14} stroke={1.8} />
              <span>{reason}</span>
            </p>
          )}
        </div>

        <footer className="k-ib-pop__foot">
          {alwaysOption && alwaysLabel && (
            <button
              type="button"
              className="k-ib-quiet"
              disabled={busy}
              title={alwaysOption.description}
              onClick={() => void submitPermission(alwaysOption, alwaysLabel)}
            >
              <Icon icon={TickDouble02Icon} size={15} stroke={1.8} />
              <span className="truncate">{alwaysLabel}</span>
            </button>
          )}
          <span className="flex-1" />
          {denyOption && (
            <button
              type="button"
              className="k-ib-btn"
              disabled={busy}
              onClick={() => void submitPermission(denyOption, t('inbox.requests.denied'))}
            >
              {t('inbox.requests.deny')}
            </button>
          )}
          <button
            type="button"
            className="k-ib-btn"
            data-kind={isDestructive ? 'danger' : 'main'}
            disabled={busy || !allowOnce}
            onClick={() => allowOnce && void submitPermission(allowOnce, allowOnceLabel)}
          >
            <span>{allowOnceLabel}</span>
            {isDestructive && <kbd className="k-ib-btn__kbd">{formatShortcut('Mod+Enter')}</kbd>}
          </button>
        </footer>
      </ProtectedSurface>
    )
  }

  // ---- 2. Question (single question, single-select) ----
  if (isQuestion && permission?.questions && permission.questions.length === 1) {
    const q = permission.questions[0]!
    if (!q.multiSelect && !q.secret) {
      const allowsText = q.allowsText || q.options.length === 0
      return (
        <div>
          {!omitQuestionHeading && (
            <p className="k-ib-q" dir="auto">
              {q.question}
            </p>
          )}
          <div ref={OPTS_GLIDE} className="k-ib-opts">
            {q.options.map((opt, idx) => {
              const parsed = splitRecommendedOption(opt.label)
              return (
                <button
                  key={`${opt.label}:${idx}`}
                  type="button"
                  className="k-ib-opt"
                  disabled={busy}
                  onClick={() => void submitSingleQuestionChoice(idx, parsed.text)}
                >
                  <kbd className="k-ib-opt__kbd">{idx + 1}</kbd>
                  <span className="k-ib-opt__body">
                    <span className="k-ib-opt__title" dir="auto">
                      {parsed.text}
                    </span>
                    {opt.description && (
                      <span className="k-ib-opt__desc" dir="auto">
                        {opt.description}
                      </span>
                    )}
                  </span>
                  {parsed.recommended ? (
                    <em className="k-ib-opt__tag">{t('inbox.requests.recommended')}</em>
                  ) : null}
                </button>
              )
            })}
            {allowsText && (
              <label className="k-ib-opt k-ib-opt--own">
                <kbd className="k-ib-opt__kbd">{q.options.length + 1}</kbd>
                <input
                  ref={ownInputRef}
                  type="text"
                  className="k-ib-opt__input"
                  value={ownText}
                  disabled={busy}
                  placeholder={t('inbox.requests.somethingElse')}
                  aria-label={t('inbox.requests.somethingElse')}
                  dir="auto"
                  onChange={(e) => setOwnText(e.target.value)}
                  onBlur={() => ime.reset()}
                  onCompositionStart={() => ime.onCompositionStart()}
                  onCompositionEnd={() => ime.onCompositionEnd()}
                  onKeyDown={(e) => {
                    if (shouldSubmitOnEnterKeyDown(e, { imeGuard: ime }) && ownText.trim()) {
                      e.preventDefault()
                      void submitSingleQuestionChoice(null, ownText.trim())
                    }
                  }}
                />
              </label>
            )}
          </div>
        </div>
      )
    }
  }

  // ---- 3. Decision / Pick (numbered options + thumbnails + Enlarge over session) ----
  if (decisionEntry) {
    return (
      <div>
        {!omitQuestionHeading && (
          <p className="k-ib-q" dir="auto">
            {decisionEntry.title}
          </p>
        )}
        <div ref={OPTS_GLIDE} className="k-ib-opts">
          {decisionEntry.options.map((opt, idx) => (
            <button
              key={opt.id}
              type="button"
              className="k-ib-opt"
              disabled={busy}
              onClick={() => void submitDecisionPick(opt.id, opt.label)}
            >
              <kbd className="k-ib-opt__kbd">{idx + 1}</kbd>
              {opt.preview && (
                <span className="k-ib-opt__thumb">
                  <DecisionPreviewMedia sessionId={item.sessionId} option={opt} />
                </span>
              )}
              <span className="k-ib-opt__body">
                <span className="k-ib-opt__title" dir="auto">
                  {opt.label}
                </span>
                {opt.summary && (
                  <span className="k-ib-opt__desc" dir="auto">
                    {opt.summary}
                  </span>
                )}
              </span>
              {opt.recommended && (
                <em className="k-ib-opt__tag">{t('inbox.requests.recommended')}</em>
              )}
            </button>
          ))}
        </div>
        <footer className="k-ib-pop__foot">
          <button
            type="button"
            className="k-ib-quiet"
            onClick={() => onEnlargeDecision(item.sessionId, decisionEntry.id)}
          >
            <Icon icon={ArrowExpand01Icon} size={14} stroke={1.8} />
            <span>{t('inbox.requests.enlargeCompare')}</span>
          </button>
          <span className="flex-1" />
          <button
            type="button"
            className="k-ib-btn"
            onClick={() => {
              onClose()
              openRequestSession(item)
            }}
          >
            {t('inbox.requests.openSession')}
          </button>
        </footer>
      </div>
    )
  }

  // ---- 4. Plan approval ----
  if (isPlan && permission?.plan) {
    const keepOption =
      permission.options.find((o) => o.note) ??
      permission.options.find((o) => o.kind === 'reject_once' || o.kind === 'reject_always') ??
      null
    const approveOption =
      permission.options.find((o) => o.preferred && o !== keepOption) ??
      permission.options.find((o) => o !== keepOption) ??
      null

    return (
      <div>
        <div className="k-ib-ask">
          <div className="k-ib-ask__top">
            <span className="k-ib-ask__icon" aria-hidden="true">
              <Icon icon={File01Icon} size={16} stroke={1.7} />
            </span>
            <span className="k-ib-ask__label" dir="auto">
              {t('inbox.requests.planReady')}
            </span>
          </div>
        </div>
        <div ref={ROWS_GLIDE} className="k-ib-rows">
          <button
            type="button"
            className="k-ib-att"
            onClick={() => {
              onClose()
              openRequestSession(item)
            }}
          >
            <span className="k-ib-att__icon" aria-hidden="true">
              <Icon icon={File01Icon} size={17} stroke={1.6} />
            </span>
            <span className="k-ib-att__name" dir="auto">
              {item.title}
            </span>
            <span className="k-ib-att__detail">{t('inbox.requests.viewFullPlan')}</span>
            <span className="k-ib-att__end" aria-hidden="true">
              <Icon icon={ArrowUpRight01Icon} size={14} stroke={1.9} />
            </span>
          </button>
        </div>
        <footer className="k-ib-pop__foot">
          <span className="flex-1" />
          {keepOption && (
            <button
              type="button"
              className="k-ib-btn"
              disabled={busy}
              onClick={() => {
                onClose()
                openRequestSession(item)
              }}
            >
              {t('inbox.requests.sendBack')}
            </button>
          )}
          <button
            type="button"
            className="k-ib-btn"
            data-kind="main"
            disabled={busy || !approveOption}
            onClick={() =>
              approveOption && void submitPermission(approveOption, t('inbox.requests.approved'))
            }
          >
            {t('inbox.requests.approve')}
          </button>
        </footer>
      </div>
    )
  }

  // ---- 5. Fallback for multi-question, forms, access, settings/MCP/extension changes ----
  const displayAgent = agentName(item.agentId, item.agentHostId)
  if (replica?.state?.byId[item.entryId]) {
    return (
      <div className="ks-thread max-h-96 overflow-y-auto">
        <Entry
          sessionId={item.sessionId}
          entryId={item.entryId}
          projectPath={item.summary.projectPath}
          agentName={displayAgent}
        />
      </div>
    )
  }

  return (
    <div>
      <div className="k-ib-ask">
        <div className="k-ib-ask__top">
          <span className="k-ib-ask__icon" aria-hidden="true">
            <Icon icon={HelpCircleIcon} size={16} stroke={1.7} />
          </span>
          <span className="k-ib-ask__label" dir="auto">
            {item.title}
          </span>
        </div>
      </div>
      <footer className="k-ib-pop__foot">
        <span className="flex-1" />
        <button
          type="button"
          className="k-ib-btn"
          data-kind="main"
          onClick={() => {
            onClose()
            openRequestSession(item)
          }}
        >
          {t('inbox.requests.openSession')}
        </button>
      </footer>
    </div>
  )
}

export default RequestCard
