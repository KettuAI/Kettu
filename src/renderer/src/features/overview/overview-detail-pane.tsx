// Right detail pane for Overview:
// - 440 px wide for workflow tasks (with vertical real flowchart & interactive step inspection)
// - 392 px wide for sessions, Bot work, and routines
// - Lazily loads `tasks.get` / `sessions.outputs` / live thread replica ONLY for the selected item
// - Reuses `RequestCardBody` (with ProtectedSurface & 4s undo) and `StepNeedCards` without weakening rules

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowLeft01Icon,
  ArrowUp02Icon,
  ArrowUpRight01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  File01Icon,
  FlowIcon,
  Folder01Icon,
  GitPullRequestIcon,
  LinkSquare02Icon,
  Message01Icon,
  MoreHorizontalIcon,
  PauseCircleIcon,
  PlayIcon,
  RefreshIcon,
  Tick02Icon,
  Undo02Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { createImeCompositionGuard, shouldSubmitOnEnterKeyDown } from '@shared/ime-guard'
import {
  defaultOverviewFlowStep,
  formatCjkBoundaries,
  overviewFlowStepState,
  summaryStepLabel,
  taskViewSummarySteps,
  taskViewToSummaryEdges,
} from '@shared/overview-flow'
import type { RoutineRun } from '@shared/routines'
import {
  canSubmitTaskStepDraft,
  EMPTY_TASK_STEP_DRAFT,
  getTaskStepDraft,
  getTaskStepDraftVersion,
  resolveTaskComposerStepId,
  resolveTaskStepSendMode,
} from '@shared/task-workbench'
import type { TaskSummary, TaskView } from '@shared/workflow'
import { markSessionUnread } from '@renderer/app/actions'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { openBotChat } from '@renderer/features/bots/open-bot-chat'
import { RequestCardBody, type RequestUndoRecord } from '@renderer/features/inbox/request-card'
import { useInboxUiStore } from '@renderer/features/inbox/inbox-store'
import type { InboxRequestItem } from '@renderer/features/inbox/requests-model'
import { sendInboxNote } from '@renderer/features/inbox/send-note'
import { formatInboxDuration, formatInboxTime } from '@renderer/features/inbox/time-format'
import { refreshSessionRequests } from '@renderer/features/inbox/use-requests'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { quickArchiveSession } from '@renderer/features/sidebar/archive-with-undo'
import { useOutputs } from '@renderer/features/sidebar/use-outputs'
import { archiveTask, updateTask } from '@renderer/features/tasks/actions'
import { latestRound } from '@renderer/features/tasks/model'
import { StepNeedCards } from '@renderer/features/tasks/needs'
import { errorMessage, host, hostAt, sessionHost, taskHost } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { sendErrorMessage, sendOnce } from '@renderer/lib/send-once'
import { useNow } from '@renderer/lib/use-now'
import { agentName } from '@renderer/stores/agents'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { isAway, useOtherHost } from '@renderer/stores/hosts'
import { resumeInterruptedSession } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { focusSession, registerLiveViewer, useThreadsStore } from '@renderer/stores/threads'
import { openArtifact, openRoutine, openSession, openTask } from '@renderer/stores/view'
import { useHostName } from '@renderer/stores/window-host'
import { OverviewFlowGraph } from './overview-flow-graph'
import type { OverviewWorkItem } from './overview-model'

const UNDO_DURATION_MS = 4_000

function githubRefLabel(url: string): string {
  const match = /\/(pull|issues)\/(\d+)$/.exec(url)
  if (match) return match[1] === 'pull' ? `PR #${match[2]}` : `#${match[2]}`
  return url
}

/** Splits off the first sentence when the request spans multiple sentences or lines. */
function splitFirstSentence(raw: string): { lead: string; hasMore: boolean } {
  const text = raw.trim()
  const firstLine = text.split('\n')[0]?.trim() ?? text
  const sentenceMatch = /^(.+?[。！？!?]|.+?\.(?=\s|$))/.exec(firstLine)
  const lead = sentenceMatch ? sentenceMatch[1]!.trim() : firstLine
  const hasMore = lead.length < text.length || lead.length > 110
  return {
    lead: lead.length > 110 ? `${lead.slice(0, 110).trimEnd()}…` : lead,
    hasMore,
  }
}

/** Original task or session request shown at the top of the detail pane; folds long text. */
function PromptIntro({ text }: { text: string }) {
  const { t } = useTranslation('overview')
  const [expanded, setExpanded] = useState(false)
  const { lead, hasMore } = useMemo(() => splitFirstSentence(text), [text])
  return (
    <div className="k-ov-prompt" data-testid="overview-detail-prompt">
      <p dir="auto">{expanded || !hasMore ? text.trim() : lead}</p>
      {hasMore && (
        <button
          type="button"
          className="k-ov-prompt__toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? t('overview.detail.promptCollapse') : t('overview.detail.promptExpand')}
        </button>
      )}
    </div>
  )
}

export function OverviewDetailPane({
  item,
  selectedStepId,
  narrow,
  requests,
  onSelectStep,
  onClose,
  onOpenInboxSender,
  onRequestStop,
}: {
  item: OverviewWorkItem
  selectedStepId: string | null
  narrow: boolean
  requests: readonly InboxRequestItem[]
  onSelectStep: (stepId: string) => void
  onClose: () => void
  onOpenInboxSender: (senderKey: string) => void
  onRequestStop: (item: OverviewWorkItem) => void
}) {
  const { t, i18n } = useTranslation(['overview', 'session', 'tasks'])
  const { t: ts } = useTranslation('session')
  const hostName = useHostName()
  const now = useNow()
  const openDecisionCompare = useInboxUiStore((s) => s.openDecisionCompare)

  const [lastAnswered, setLastAnswered] = useState<RequestUndoRecord | null>(null)
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [replyText, setReplyText] = useState('')
  const [sending, setSending] = useState(false)
  const [stepsOpen, setStepsOpen] = useState(false)
  const [taskLoadSettled, setTaskLoadSettled] = useState(false)
  const [ime] = useState(createImeCompositionGuard)

  const clearUndo = useCallback(() => {
    if (undoTimerRef.current !== null) {
      clearTimeout(undoTimerRef.current)
      undoTimerRef.current = null
    }
    setLastAnswered(null)
  }, [])

  useEffect(() => () => clearUndo(), [clearUndo])

  const recordAnswered = useCallback((record: RequestUndoRecord) => {
    if (undoTimerRef.current !== null) clearTimeout(undoTimerRef.current)
    setLastAnswered(record)
    undoTimerRef.current = setTimeout(() => {
      undoTimerRef.current = null
      setLastAnswered(null)
    }, UNDO_DURATION_MS)
  }, [])

  const handleUndo = useCallback(async () => {
    if (!lastAnswered) return
    const rec = lastAnswered
    clearUndo()
    try {
      if (rec.isDecision && rec.entryId) {
        await host('decisions.undo', { sessionId: rec.sessionId, entryId: rec.entryId })
        refreshSessionRequests(rec.sessionId)
        return
      }
      await sendInboxNote(rec.sessionId, t('inbox.requests.undoPrompt'))
      toast(t('inbox.requests.undoneToast'))
    } catch (caught) {
      toast(errorMessage(caught), undefined, { tone: 'warning' })
    }
  }, [lastAnswered, clearUndo, t])

  // Lazily mark unread item as read once when opened in the detail pane.
  // Guarded by a per-mount ref so a failed RPC never re-triggers in a loop.
  const markedReadRef = useRef(false)
  useEffect(() => {
    if (markedReadRef.current) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    markedReadRef.current = true
    if (item.kind === 'flow' && item.activityTask?.task.unread) {
      void updateTask(item.id, { unread: false }).catch(() => {})
      return
    }
    const session = item.activitySession?.node.summary ?? item.idleNode?.summary
    if (session && session.attention === 'unread' && !session.manualUnread) {
      void markSessionUnread(session.id, false).catch(() => {})
    }
    if (item.inboxSender?.latest?.unread && !item.inboxSender.hasHandOff) {
      void useAgentInboxStore.getState().markRead(item.inboxSender.latest.id, false)
    }
  }, [
    item.key,
    item.kind,
    item.id,
    item.activityTask?.task.unread,
    item.activitySession,
    item.idleNode,
    item.inboxSender,
  ])

  // Lazy load full TaskView only when a workflow item is selected.
  const taskView = useTasksStore((s) => (item.kind === 'flow' ? s.views[item.id] : undefined))
  const taskLoading = item.kind === 'flow' && !taskView && !taskLoadSettled
  useEffect(() => {
    if (item.kind !== 'flow' || taskView) return
    let live = true
    void useTasksStore
      .getState()
      .read(item.id)
      .catch(() => {})
      .finally(() => {
        if (live) setTaskLoadSettled(true)
      })
    return () => {
      live = false
    }
  }, [item.kind, item.id, taskView])

  // Lazy load Session outputs and live thread replica only for the selected session/Bot.
  const sessionSummary =
    item.kind === 'chat' || item.kind === 'bot'
      ? (item.activitySession?.node.summary ?? item.idleNode?.summary ?? null)
      : null
  const outputs = useOutputs(sessionSummary)
  const replica = useThreadsStore((s) =>
    sessionSummary ? s.replicas[sessionSummary.id] : undefined,
  )

  useEffect(() => {
    if (!sessionSummary) return
    void focusSession(sessionSummary.id)
    return registerLiveViewer(sessionSummary.id)
  }, [sessionSummary?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  // Lazy load recent routine runs only when a routine item is selected.
  const [routineRuns, setRoutineRuns] = useState<RoutineRun[] | null>(null)
  useEffect(() => {
    if (item.kind !== 'time' || !item.routine) return
    let live = true
    void host('routines.runs', { routineId: item.routine.id })
      .then((res) => {
        if (live) setRoutineRuns(res.runs)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [item.kind, item.id, item.routine])

  // Matching blocking requests for this session or its subsessions.
  const matchingRequests = useMemo(() => {
    if (item.kind === 'flow') return []
    const ids = new Set<string>([item.id, ...item.subsessions.map((s) => s.id)])
    if (item.routine?.activeRun?.sessionId) ids.add(item.routine.activeRun.sessionId)
    return requests.filter((req) => req.source !== 'task' && ids.has(req.sessionId))
  }, [item.kind, item.id, item.subsessions, item.routine, requests])

  // Extract first user prompt and past decisions from live replica when available.
  const threadExtracts = useMemo(() => {
    const state = replica?.state
    if (!state)
      return {
        firstPrompt: null as string | null,
        firstPromptAt: null as number | null,
        pastDecisions: [] as Array<{ id: string; title: string; picked: string }>,
      }
    let firstPrompt: string | null = null
    let firstPromptAt: number | null = null
    const pastDecisions: Array<{ id: string; title: string; picked: string }> = []
    for (const entryId of state.order) {
      const entry = state.byId[entryId]
      if (!entry) continue
      if (firstPrompt === null && entry.kind === 'user' && !entry.approval && !entry.kettu) {
        const text = entry.content
          .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
          .map((part) => part.text)
          .join('\n')
          .trim()
        if (text) {
          firstPrompt = text
          firstPromptAt = entry.at ?? null
        }
      }
      if (entry.kind === 'decision' && entry.status === 'answered' && entry.answer) {
        const picked =
          entry.answer.kind === 'pick'
            ? (entry.answer.optionLabel ??
              entry.options.find((o) => o.id === entry.answer!.optionId)?.label ??
              entry.answer.optionId ??
              '')
            : (entry.answer.note ?? '')
        if (picked) pastDecisions.push({ id: entry.id, title: entry.title, picked })
      }
    }
    return { firstPrompt, firstPromptAt, pastDecisions: pastDecisions.slice(-4).reverse() }
  }, [replica])

  const openFullTarget = () => {
    if (item.kind === 'flow') {
      openTask(item.id)
      return
    }
    if (item.kind === 'time') {
      openRoutine(item.id)
      return
    }
    if (!sessionSummary) return
    if (sessionSummary.origin === 'bot_main' && sessionSummary.bot?.botId) {
      openBotChat(sessionSummary.bot.botId, sessionSummary.id, null)
      return
    }
    openSession(sessionSummary.id, sessionSummary.projectPath)
  }

  const handleSendNote = async () => {
    if (!sessionSummary || sending) return
    const text = replyText.trim()
    if (!text) return
    setSending(true)
    try {
      await sendInboxNote(sessionSummary.id, text)
      setReplyText('')
      toast(t('overview.toast.sent'))
    } catch (caught) {
      toast(errorMessage(caught), undefined, { tone: 'warning' })
    } finally {
      setSending(false)
    }
  }

  const handleStopSession = async () => {
    if (!sessionSummary) return
    try {
      await host('sessions.cancel', { sessionId: sessionSummary.id })
    } catch (caught) {
      toast(errorMessage(caught), undefined, { tone: 'warning' })
    }
  }

  const isFlow = item.kind === 'flow' && item.activityTask !== undefined
  const taskSummary = item.activityTask?.task
  const defaultStepSource =
    taskView && taskSummary && taskView.updatedAt >= taskSummary.updatedAt ? taskView : taskSummary
  const activeStepId =
    isFlow && taskSummary
      ? selectedStepId && taskSummary.steps.some((s) => s.id === selectedStepId)
        ? selectedStepId
        : defaultOverviewFlowStep(defaultStepSource!)
      : null
  const activeStepSummary =
    isFlow && taskSummary && activeStepId
      ? (taskSummary.steps.find((s) => s.id === activeStepId) ?? null)
      : null
  const propAgentId = activeStepSummary?.agentId ?? item.agentId

  const statusText = item.ended
    ? t('overview.tag.stopped')
    : item.state === 'wait'
      ? t('overview.detail.stateWaiting')
      : item.state === 'cut'
        ? t('overview.detail.stateInterrupted')
        : item.state === 'run'
          ? t('overview.detail.stateRunning')
          : item.state === 'done'
            ? t('overview.detail.stateDone')
            : t('overview.detail.stateIdle')

  const startedLabel = item.startedAt ? formatInboxTime(item.startedAt, i18n.language, now) : ''
  const elapsedLabel =
    item.state === 'run' && item.startedAt && now > item.startedAt
      ? formatInboxDuration(now - item.startedAt, i18n.language)
      : outputs?.turnMs
        ? formatInboxDuration(outputs.turnMs, i18n.language)
        : ''

  const whereText = [item.projectName ?? t('overview.noProject'), hostName(item.hostId)]
    .filter(Boolean)
    .join(' · ')

  const showComposer =
    sessionSummary !== null && sessionSummary.origin !== 'bot_work' && item.state !== 'idle'
  const showWorkflowComposer =
    isFlow &&
    taskSummary !== undefined &&
    !item.ended &&
    taskSummary.status !== 'cancelled' &&
    taskView?.status !== 'cancelled'
  const promptAtLabel =
    threadExtracts.firstPromptAt !== null
      ? formatInboxTime(threadExtracts.firstPromptAt, i18n.language, now)
      : startedLabel

  return (
    <aside
      className="k-ov-pane"
      data-flow={isFlow ? '' : undefined}
      data-narrow={narrow ? '' : undefined}
      data-kettu-region="overview-detail"
      aria-label={item.title}
    >
      <header className="k-ov-pane__head">
        {narrow && (
          <button
            type="button"
            className="k-ov-pane__icon-btn"
            aria-label={t('inbox.actions.back')}
            onClick={onClose}
          >
            <Icon icon={ArrowLeft01Icon} size={16} stroke={2} />
          </button>
        )}
        <b dir="auto">{item.title}</b>
        <button type="button" className="k-ov-pane__open" onClick={openFullTarget}>
          <span>
            {isFlow
              ? t('overview.detail.openFlow')
              : item.kind === 'time'
                ? t('overview.detail.openRoutine')
                : t('overview.detail.openSession')}
          </span>
          <Icon icon={ArrowUpRight01Icon} size={13} stroke={2} />
        </button>
        {!narrow && (
          <button
            type="button"
            className="k-ov-pane__icon-btn"
            aria-label={t('inbox.actions.close')}
            onClick={onClose}
          >
            <Icon icon={Cancel01Icon} size={15} stroke={1.9} />
          </button>
        )}
      </header>

      <div className="k-ov-pane__body">
        {/* Undo strip for answers just submitted inside the detail pane */}
        {lastAnswered && (
          <div className="k-ov-undo-inline" role="status">
            <Icon icon={Tick02Icon} size={14} stroke={2.2} />
            <span className="truncate" dir="auto">
              {lastAnswered.label}
            </span>
            <button type="button" onClick={() => void handleUndo()}>
              {t('inbox.actions.undo')}
            </button>
          </div>
        )}

        {/* 0. Original request sentence at the top for workflows and active/interrupted sessions */}
        {isFlow && taskView?.text?.trim() && <PromptIntro text={taskView.text} />}
        {!isFlow && item.state !== 'done' && threadExtracts.firstPrompt && (
          <PromptIntro text={threadExtracts.firstPrompt} />
        )}

        {/* 1. Workflow vertical flowchart & selected step card */}
        {isFlow && taskSummary && (
          <WorkflowDetailSection
            taskSummary={taskSummary}
            taskView={taskView}
            loading={taskLoading}
            activeStepId={activeStepId}
            hostId={item.hostId}
            ended={item.ended}
            onSelectStep={onSelectStep}
          />
        )}

        {/* 2. Blocking waiting request card on top (reusing RequestCardBody with ProtectedSurface) */}
        {!isFlow && matchingRequests.length > 0 && (
          <div className="k-ov-ask" data-kettu-region="overview-request-card">
            <p className="k-ov-ask__head">
              <em>{t('overview.tag.waiting')}</em>
              <span>
                {matchingRequests.length > 1
                  ? t('overview.detail.moreWaiting', { count: matchingRequests.length })
                  : matchingRequests[0]!.subtitleSession}
              </span>
            </p>
            <RequestCardBody
              key={matchingRequests[0]!.key}
              item={matchingRequests[0]!}
              ts={ts}
              onAnswered={recordAnswered}
              onEnlargeDecision={(sessionId, entryId) => openDecisionCompare(sessionId, entryId)}
              onClose={onClose}
            />
          </div>
        )}

        {/* 2b. Non-blocking Inbox todo card when no blocking request is active */}
        {!isFlow && matchingRequests.length === 0 && item.inboxSender?.hasHandOff && (
          <div className="k-ov-ask">
            <p className="k-ov-ask__head">
              <em>{t('overview.tag.waiting')}</em>
              <span>{item.inboxSender.name}</span>
            </p>
            <h3 className="k-ov-ask__title" dir="auto">
              {item.inboxSender.headline}
            </h3>
            {item.inboxSender.latest?.context && (
              <p className="k-ov-ask__body" dir="auto">
                {item.inboxSender.latest.context}
              </p>
            )}
            <footer className="k-ov-ask__foot">
              <button
                type="button"
                className="k-ib-btn"
                data-kind="main"
                onClick={() => onOpenInboxSender(item.inboxSender!.key)}
              >
                {t('overview.detail.handleInInbox')}
              </button>
            </footer>
          </div>
        )}

        {/* 2c. Interrupted session quick Continue banner */}
        {!isFlow && item.canContinue && sessionSummary && (
          <div className="k-ov-banner">
            <Icon icon={PauseCircleIcon} size={16} stroke={1.8} />
            <span className="flex-1">{t('overview.detail.interruptedHint')}</span>
            {item.canArchive && (
              <button
                type="button"
                className="k-ib-btn"
                onClick={() => {
                  quickArchiveSession(sessionSummary)
                  onClose()
                }}
              >
                {t('overview.actions.archive')}
              </button>
            )}
            <button
              type="button"
              className="k-ib-btn"
              data-kind="main"
              onClick={() => void resumeInterruptedSession(sessionSummary.id)}
            >
              <Icon icon={PlayIcon} size={13} stroke={2} />
              <span>{t('overview.actions.continue')}</span>
            </button>
          </div>
        )}

        {/* 3. Completed item: show what you asked, then what it finished */}
        {!isFlow && item.state === 'done' && (
          <ul className="k-ov-thread">
            {threadExtracts.firstPrompt && (
              <li>
                <span className="k-ov-thread__i">
                  <span className="k-ov-me">{t('overview.detail.you')}</span>
                </span>
                <div>
                  <p className="k-ov-thread__h">
                    <b>{t('overview.detail.you')}</b>
                    {promptAtLabel && <time>{promptAtLabel}</time>}
                  </p>
                  <p dir="auto">{threadExtracts.firstPrompt}</p>
                </div>
              </li>
            )}
            <li>
              <span className="k-ov-thread__i">
                {item.bot ? (
                  <BotAvatar
                    avatar={item.bot.avatar}
                    name={item.bot.name}
                    botId={item.bot.id}
                    size={22}
                    surface="sidebar"
                  />
                ) : item.agentId ? (
                  <AgentMark agent={item.agentId} size={18} hostId={item.hostId} />
                ) : (
                  <Icon icon={CheckmarkCircle02Icon} size={18} stroke={1.8} />
                )}
              </span>
              <div>
                <p className="k-ov-thread__h">
                  <b>
                    {item.botName ??
                      (item.agentId ? agentName(item.agentId, item.hostId) : item.title)}
                  </b>
                  {elapsedLabel && <time>{elapsedLabel}</time>}
                </p>
                {outputs?.plan && outputs.plan.length > 0 && (
                  <>
                    <button
                      type="button"
                      className="k-ov-fan"
                      aria-expanded={stepsOpen}
                      onClick={() => setStepsOpen((prev) => !prev)}
                    >
                      <Icon icon={CheckmarkCircle02Icon} size={14} stroke={1.9} />
                      <span>
                        {t('overview.detail.completedSteps', { count: outputs.plan.length })}
                      </span>
                      <Icon icon={ArrowDown01Icon} size={12} stroke={2} />
                    </button>
                    {stepsOpen && (
                      <ul className="k-ov-fan__list">
                        {outputs.plan.map((p, idx) => (
                          <li key={idx} dir="auto">
                            {p.content}
                          </li>
                        ))}
                      </ul>
                    )}
                  </>
                )}
                <p dir="auto">
                  {sessionSummary?.lastTurn?.summary ||
                    outputs?.reply ||
                    item.routine?.lastRun?.output ||
                    t('overview.status.done')}
                </p>
              </div>
            </li>
          </ul>
        )}

        {/* 4. Properties list */}
        <dl className="k-ov-props">
          {isFlow && taskSummary?.workflowName && (
            <div>
              <dt>{t('overview.detail.propFlow')}</dt>
              <dd>
                <span className="k-ov-props__i">
                  <Icon icon={FlowIcon} size={14} stroke={1.8} />
                </span>
                <span className="truncate" dir="auto">
                  {taskSummary.workflowShortName || taskSummary.workflowName}
                </span>
              </dd>
            </div>
          )}
          <div>
            <dt>{t('overview.detail.propStatus')}</dt>
            <dd>
              <span className="k-ov-props__i" data-s={item.state}>
                {item.state === 'run' ? (
                  <TurnDots phase="working" />
                ) : item.state === 'done' ? (
                  <Icon icon={CheckmarkCircle02Icon} size={14} stroke={2} />
                ) : item.state === 'wait' ? (
                  <Icon icon={Alert02Icon} size={14} stroke={2} />
                ) : (
                  <Icon icon={PauseCircleIcon} size={14} stroke={1.8} />
                )}
              </span>
              <span>{statusText}</span>
              {elapsedLabel && <small>{elapsedLabel}</small>}
            </dd>
          </div>
          <div>
            <dt>{t('overview.detail.propWho')}</dt>
            <dd>
              <span className="k-ov-props__i">
                {item.bot ? (
                  <BotAvatar
                    avatar={item.bot.avatar}
                    name={item.bot.name}
                    botId={item.bot.id}
                    size={16}
                    surface="sidebar"
                  />
                ) : propAgentId ? (
                  <AgentMark agent={propAgentId} size={14} hostId={item.hostId} />
                ) : null}
              </span>
              <span className="truncate">
                {item.botName ??
                  (propAgentId
                    ? agentName(propAgentId, item.hostId)
                    : t('overview.detail.unknown'))}
              </span>
            </dd>
          </div>
          <div>
            <dt>{t('overview.detail.propWhere')}</dt>
            <dd>
              <span className="k-ov-props__i">
                <Icon icon={Folder01Icon} size={14} stroke={1.8} />
              </span>
              <span className="truncate" dir="auto">
                {whereText}
              </span>
            </dd>
          </div>
          {startedLabel && (
            <div>
              <dt>{t('overview.detail.propStarted')}</dt>
              <dd>
                <span className="k-ov-props__i">
                  <Icon icon={Clock01Icon} size={14} stroke={1.8} />
                </span>
                <span>{startedLabel}</span>
              </dd>
            </div>
          )}
        </dl>

        {/* 5. Session plan trail (for running / waiting / interrupted sessions) */}
        {!isFlow && item.state !== 'done' && outputs?.plan && outputs.plan.length > 0 && (
          <section className="k-ov-sec">
            <h4>
              {t('overview.detail.stepsHeading')}
              <span>
                {outputs.plan.filter((p) => p.status === 'completed').length}/{outputs.plan.length}
              </span>
            </h4>
            <ol className="k-ov-trail">
              {outputs.plan.map((step, idx) => {
                const st =
                  step.status === 'completed'
                    ? 'done'
                    : step.status === 'in_progress'
                      ? item.state === 'wait'
                        ? 'wait'
                        : 'now'
                      : 'todo'
                return (
                  <li key={idx} data-s={st}>
                    <i aria-hidden="true">
                      {st === 'done' ? (
                        <Icon icon={Tick02Icon} size={10} stroke={2.8} />
                      ) : st === 'now' ? (
                        <TurnDots phase="working" />
                      ) : null}
                    </i>
                    <span dir="auto">{step.content}</span>
                  </li>
                )
              })}
            </ol>
          </section>
        )}

        {/* 6. Routine recent runs */}
        {item.kind === 'time' && item.routine && (
          <section className="k-ov-sec">
            <h4>{t('overview.detail.recentRuns')}</h4>
            {item.routine.lastRun?.error?.message && (
              <p className="k-ov-error-note" dir="auto">
                {item.routine.lastRun.error.message}
              </p>
            )}
            <ul className="k-ov-runs">
              {(routineRuns ?? item.routine.recent ?? []).slice(0, 4).map((run) => (
                <li key={run.id}>
                  <span data-s={run.status}>{run.status}</span>
                  <small>
                    {formatInboxTime(run.endedAt ?? run.startedAt ?? 0, i18n.language, now)}
                  </small>
                  {run.sessionId && (
                    <button
                      type="button"
                      onClick={() => openSession(run.sessionId!, item.routine!.projectPath ?? '')}
                    >
                      {t('overview.detail.openSession')}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* 7. Subsessions */}
        {item.subsessions.length > 0 && (
          <section className="k-ov-sec">
            <h4>
              {t('overview.detail.subsessionsHeading')}
              <span>{item.subsessions.length}</span>
            </h4>
            <ul className="k-ov-sublist">
              {item.subsessions.map((sub) => (
                <li key={sub.id}>
                  <button
                    type="button"
                    onClick={() => openSession(sub.id, sub.summary.projectPath)}
                  >
                    <AgentMark agent={sub.agentId} size={14} hostId={sub.hostId} />
                    <span className="truncate" dir="auto">
                      {sub.title}
                    </span>
                    <small data-s={sub.state}>
                      {sub.state === 'wait'
                        ? t('overview.tag.waiting')
                        : sub.state === 'run'
                          ? t('overview.status.running')
                          : t('overview.status.done')}
                    </small>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* 8. Outputs (artifacts & PRs/issues) */}
        {((outputs && (outputs.artifacts.length > 0 || outputs.references.length > 0)) ||
          (taskView?.deliverables && taskView.deliverables.length > 0)) && (
          <section className="k-ov-sec">
            <h4>{t('overview.detail.outputsHeading')}</h4>
            <div className="k-ov-outs">
              {outputs?.references.map((url) => (
                <a key={url} href={url} target="_blank" rel="noreferrer" className="k-ov-out-chip">
                  <Icon icon={GitPullRequestIcon} size={14} stroke={1.8} />
                  <span>{githubRefLabel(url)}</span>
                </a>
              ))}
              {outputs?.artifacts.map((art) => (
                <button
                  key={art.id}
                  type="button"
                  className="k-ov-out-chip"
                  onClick={() => openArtifact(art.id)}
                >
                  <Icon icon={File01Icon} size={14} stroke={1.8} />
                  <span className="truncate">{art.title}</span>
                </button>
              ))}
              {taskView?.deliverables?.map((del, idx) => {
                if (del.kind === 'pull_request') {
                  return (
                    <a
                      key={`pr:${del.url}`}
                      href={del.url}
                      target="_blank"
                      rel="noreferrer"
                      className="k-ov-out-chip"
                    >
                      <Icon icon={GitPullRequestIcon} size={14} stroke={1.8} />
                      <span>{githubRefLabel(del.url)}</span>
                    </a>
                  )
                }
                if (del.kind === 'document') {
                  return (
                    <button
                      key={`doc:${del.artifactId}`}
                      type="button"
                      className="k-ov-out-chip"
                      onClick={() => openArtifact(del.artifactId)}
                    >
                      <Icon icon={File01Icon} size={14} stroke={1.8} />
                      <span className="truncate">{del.title}</span>
                    </button>
                  )
                }
                if (del.kind === 'link') {
                  return (
                    <a
                      key={`link:${idx}`}
                      href={del.url}
                      target="_blank"
                      rel="noreferrer"
                      className="k-ov-out-chip"
                    >
                      <Icon icon={LinkSquare02Icon} size={14} stroke={1.8} />
                      <span className="truncate">{del.title}</span>
                    </a>
                  )
                }
                return (
                  <span key={`file:${idx}`} className="k-ov-out-chip">
                    <Icon icon={File01Icon} size={14} stroke={1.8} />
                    <span className="truncate">{del.title}</span>
                  </span>
                )
              })}
            </div>
          </section>
        )}

        {/* 9. Past decisions */}
        {threadExtracts.pastDecisions.length > 0 && (
          <section className="k-ov-sec">
            <h4>{t('overview.detail.pastDecisions')}</h4>
            {threadExtracts.pastDecisions.map((dec) => (
              <div key={dec.id} className="k-ov-told">
                <Icon icon={Tick02Icon} size={14} stroke={2} />
                <div>
                  <div dir="auto">{dec.picked}</div>
                  <small dir="auto">{dec.title}</small>
                </div>
              </div>
            ))}
          </section>
        )}
      </div>

      {/* Footer: step composer for workflows, session composer for chats; empty for cancelled workflows */}
      <footer className="k-ov-pane__foot">
        {item.state === 'done' && item.canArchive && (
          <div className="k-ov-pane__actions">
            <button
              type="button"
              className="k-ib-btn"
              onClick={() => {
                if (isFlow && taskSummary) {
                  archiveTask(taskSummary)
                  onClose()
                } else if (sessionSummary) {
                  quickArchiveSession(sessionSummary)
                  onClose()
                }
              }}
            >
              {t('overview.actions.archive')}
            </button>
          </div>
        )}
        {showWorkflowComposer && taskSummary && (
          <WorkflowStepComposer
            task={taskSummary}
            view={taskView}
            selectedStepId={activeStepId ?? ''}
            canStop={item.canStop}
            onRequestStop={() => onRequestStop(item)}
          />
        )}
        {showComposer && (
          <div className="k-ov-say">
            <input
              type="text"
              value={replyText}
              disabled={sending}
              placeholder={
                item.state === 'done'
                  ? t('inbox.reply.followUpPlaceholder')
                  : t('overview.detail.notePlaceholder')
              }
              aria-label={t('inbox.reply.ariaLabel', { name: item.title })}
              dir="auto"
              onChange={(e) => setReplyText(e.target.value)}
              onBlur={() => ime.reset()}
              onCompositionStart={() => ime.onCompositionStart()}
              onCompositionEnd={() => ime.onCompositionEnd()}
              onKeyDown={(e) => {
                if (shouldSubmitOnEnterKeyDown(e, { imeGuard: ime }) && replyText.trim()) {
                  e.preventDefault()
                  void handleSendNote()
                }
              }}
            />
            {item.state === 'run' && item.canStop && (
              <button
                type="button"
                className="k-ov-stop-btn"
                onClick={() => void handleStopSession()}
              >
                {t('overview.actions.stop')}
              </button>
            )}
            <button
              type="button"
              className="k-ov-send-btn"
              disabled={sending || !replyText.trim()}
              aria-label={t('inbox.reply.send')}
              onClick={() => void handleSendNote()}
            >
              <Icon icon={ArrowUp02Icon} size={15} stroke={2.2} />
            </button>
          </div>
        )}
      </footer>
    </aside>
  )
}

function WorkflowDetailSection({
  taskSummary,
  taskView,
  loading,
  activeStepId,
  hostId,
  ended,
  onSelectStep,
}: {
  taskSummary: NonNullable<OverviewWorkItem['activityTask']>['task']
  taskView: TaskView | undefined
  loading: boolean
  activeStepId: string | null
  hostId: string | null
  ended: boolean
  onSelectStep: (stepId: string) => void
}) {
  const { t, i18n } = useTranslation(['overview', 'tasks'])
  const now = useNow()
  const [restartingStep, setRestartingStep] = useState(false)
  const targetHostId =
    taskHost(taskSummary.id) ??
    useTasksStore.getState().hosts[taskSummary.id] ??
    hostOfPath(taskSummary.projectPath) ??
    null
  const otherHost = useOtherHost(targetHostId)
  const away = targetHostId !== null && (!otherHost || isAway(otherHost.connection))

  const steps = useMemo(
    () => (taskView ? taskViewSummarySteps(taskView, i18n.language) : taskSummary.steps),
    [taskView, taskSummary.steps, i18n.language],
  )
  const edges = useMemo(
    () => (taskView ? taskViewToSummaryEdges(taskView, i18n.language) : taskSummary.edges),
    [taskView, taskSummary.edges, i18n.language],
  )

  const inspectedStep = steps.find((s) => s.id === activeStepId) ?? steps[0] ?? null
  const inspectedState = inspectedStep
    ? overviewFlowStepState(inspectedStep.state, taskSummary.status, inspectedStep)
    : 'todo'

  const handleRestartStep = async (stepId: string, stepLabel: string) => {
    if (away || restartingStep) return
    setRestartingStep(true)
    try {
      await sendOnce({
        place: 'task-retrigger',
        hostId: targetHostId,
        scope: taskSummary.id,
        sent: [stepId, '', []],
        send: (requestId) =>
          useTasksStore.getState().request(targetHostId, () =>
            hostAt(targetHostId, 'tasks.retriggerStep', {
              taskId: taskSummary.id,
              stepId,
              requestId,
            }),
          ),
      })
      toast(t('tasks:workbench.retriggerSuccess', { step: stepLabel }), undefined, {
        tone: 'success',
      })
    } catch (reason) {
      toast(sendErrorMessage(reason), undefined, { tone: 'warning' })
    } finally {
      setRestartingStep(false)
    }
  }
  const latestRound =
    taskView && inspectedStep
      ? [...taskView.rounds].reverse().find((r) => r.stepId === inspectedStep.id)
      : undefined
  const stepHasNeed = Boolean(
    taskView &&
    inspectedStep &&
    taskView.needs.some((n) => n.kind === 'circuit_breaker' || n.stepId === inspectedStep.id),
  )

  // Find unfinished upstream steps for a not-yet-started step.
  const waitingForSteps = useMemo(() => {
    if (!inspectedStep || inspectedState !== 'todo' || !edges) return []
    const incomingFrom = new Set(
      edges.filter((e) => !e.back && e.to.includes(inspectedStep.id)).map((e) => e.from),
    )
    return steps
      .filter((s) => incomingFrom.has(s.id) && s.state !== 'done' && !s.skipped)
      .map((s) => summaryStepLabel(s))
  }, [inspectedStep, inspectedState, edges, steps])

  const startAt = inspectedStep ? (inspectedStep.roundStartedAt ?? inspectedStep.startedAt) : null
  const stepDuration =
    inspectedStep && startAt !== null
      ? inspectedState === 'done' && inspectedStep.endedAt && inspectedStep.endedAt > startAt
        ? formatInboxDuration(inspectedStep.endedAt - startAt, i18n.language)
        : inspectedState === 'now' && now > startAt
          ? formatInboxDuration(now - startAt, i18n.language)
          : ''
      : ''

  return (
    <div className="k-ov-flow-detail">
      <OverviewFlowGraph
        steps={steps}
        edges={edges}
        sendBackLimit={taskView?.workflow.sendBackLimit ?? taskSummary.sendBackLimit}
        taskStatus={taskSummary.status}
        mode="vertical"
        availableWidth={400}
        hostId={hostId}
        selectedStepId={inspectedStep?.id ?? null}
        onSelectStep={onSelectStep}
      />

      {loading && !taskView && (
        <div className="k-ov-step-card" aria-busy="true">
          <Skeleton className="h-4 w-32" />
          <Skeleton className="mt-2 h-10 w-full" />
        </div>
      )}

      {taskView && inspectedStep && stepHasNeed && (
        <div className="k-ov-flow-needs">
          <StepNeedCards
            view={taskView}
            stepId={inspectedStep.id}
            inlineDocumentPreview
            onOpenArtifact={(artifactId) => openArtifact(artifactId)}
          />
        </div>
      )}

      {inspectedStep && !stepHasNeed && (
        <section className="k-ov-step-card" data-s={inspectedState}>
          <header>
            <b>{summaryStepLabel(inspectedStep)}</b>
            {inspectedStep.rounds > 1 && (
              <small>{t('overview.flow.round', { n: inspectedStep.rounds })}</small>
            )}
            <span className="flex-1" />
            {inspectedState !== 'todo' && inspectedStep.agentId && (
              <span className="k-ov-step-card__who">
                <AgentMark
                  agent={inspectedStep.agentId}
                  size={14}
                  hostId={inspectedStep.hostId ?? hostId}
                />
                <span>{agentName(inspectedStep.agentId, inspectedStep.hostId ?? hostId)}</span>
                {stepDuration && <small>{stepDuration}</small>}
              </span>
            )}
            {taskSummary.status === 'cancelled' && (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      size="icon-xs"
                      variant="quiet"
                      aria-label={t('tasks:page.more')}
                      title={t('tasks:page.more')}
                    />
                  }
                >
                  <Glyph icon={MoreHorizontalIcon} size={14} />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem
                    disabled={away || restartingStep}
                    onClick={() =>
                      void handleRestartStep(inspectedStep.id, summaryStepLabel(inspectedStep))
                    }
                  >
                    <MenuGlyph icon={RefreshIcon} />
                    {t('tasks:menu.restartStep')}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </header>

          {latestRound?.sentBack && (
            <p className="k-ov-step-card__back" dir="auto">
              <Icon icon={Undo02Icon} size={14} stroke={1.8} />
              <span>
                <b>
                  {latestRound.sentBack.by === 'person'
                    ? t('overview.flow.sentBackByYou')
                    : t('overview.flow.sentBackByStep')}
                </b>
                {latestRound.sentBack.note ||
                  latestRound.sentBack.comments[0] ||
                  t('overview.flow.sentBackDefault')}
              </span>
            </p>
          )}

          {inspectedState === 'todo' ? (
            <p>
              {inspectedStep.skipped
                ? t('tasks:state.skipped')
                : ended
                  ? t('overview.flow.notReachedStopped')
                  : waitingForSteps.length > 0
                    ? formatCjkBoundaries((slot) =>
                        t('overview.flow.waitingOnSteps', {
                          steps: waitingForSteps.map((s) => slot(s)).join(t('overview.away.sep')),
                        }),
                      )
                    : t('overview.flow.waitingPrev')}
            </p>
          ) : (
            <p dir="auto">
              {latestRound?.note ||
                inspectedStep.question ||
                (inspectedState === 'cut'
                  ? t('overview.flow.stepStopped')
                  : inspectedState === 'done'
                    ? t('overview.flow.stepDone')
                    : t('overview.flow.stepRunning'))}
            </p>
          )}

          {inspectedState !== 'todo' && (latestRound?.document || inspectedStep.sessionId) && (
            <footer>
              {latestRound?.document && (
                <button
                  type="button"
                  onClick={() => openArtifact(latestRound.document!.artifactId)}
                >
                  <Icon icon={File01Icon} size={14} stroke={1.7} />
                  <span>{latestRound.document.title}</span>
                </button>
              )}
              {inspectedStep.sessionId && (
                <button
                  type="button"
                  onClick={() =>
                    openSession(
                      inspectedStep.sessionId!,
                      inspectedStep.projectPath ?? taskSummary.projectPath,
                    )
                  }
                >
                  <Icon icon={Message01Icon} size={14} stroke={1.7} />
                  <span>{t('overview.flow.openStepSession')}</span>
                </button>
              )}
            </footer>
          )}
        </section>
      )}
    </div>
  )
}

/**
 * Step-targeted workflow composer reusing the exact same rules and send actions as TaskPage:
 * - Running local step -> `sessions.queue` into that step's live session
 * - Completed / waiting / stuck / not-reached step -> `tasks.retriggerStep` with new instructions
 */
function WorkflowStepComposer({
  task,
  view,
  selectedStepId,
  canStop,
  onRequestStop,
}: {
  task: TaskSummary
  view: TaskView | undefined
  selectedStepId: string
  canStop: boolean
  onRequestStop: () => void
}) {
  const { t, i18n } = useTranslation(['overview', 'tasks'])
  const [sending, setSending] = useState(false)
  const [ime] = useState(createImeCompositionGuard)

  const targetHostId =
    taskHost(task.id) ??
    useTasksStore.getState().hosts[task.id] ??
    hostOfPath(task.projectPath) ??
    null
  const other = useOtherHost(targetHostId)
  const away = targetHostId !== null && (!other || isAway(other.connection))

  const activeStepId = resolveTaskComposerStepId(view, selectedStepId)
  const stepDef = activeStepId ? view?.workflow.steps.find((s) => s.id === activeStepId) : undefined
  const summaryStep = task.steps.find((s) => s.id === (activeStepId || selectedStepId))
  const stepLabel = summaryStep ? summaryStepLabel(summaryStep) : (stepDef?.name ?? task.title)
  const round = view && stepDef ? latestRound(view, stepDef.id) : undefined
  const sendMode = resolveTaskStepSendMode({
    taskStatus: task.status,
    viewStatus: view?.status,
    round,
  })
  const draft = useTasksStore((s) =>
    activeStepId ? getTaskStepDraft(s.stepDrafts, task.id, activeStepId) : EMPTY_TASK_STEP_DRAFT,
  )
  const off = away || !view || !stepDef
  const canSend = !off && !sending && canSubmitTaskStepDraft(sendMode, draft)

  const placeholder =
    sendMode === 'queue'
      ? t('overview.detail.stepNotePlaceholder', { step: stepLabel })
      : t('overview.detail.stepRetriggerPlaceholder', { step: stepLabel })

  const handleSend = async () => {
    if (!canSend || !view || !stepDef || !activeStepId) return
    const targetTaskId = task.id
    const targetStepId = stepDef.id
    const liveState = useTasksStore.getState()
    const liveTask = liveState.summaries[targetTaskId] ?? task
    const liveView = liveState.views[targetTaskId] ?? view
    const liveRound = liveView ? latestRound(liveView, targetStepId) : round
    const targetSendMode = resolveTaskStepSendMode({
      taskStatus: liveTask.status,
      viewStatus: liveView?.status,
      round: liveRound,
    })
    const targetSessionId = liveRound?.sessionId ?? null
    const liveDraft = getTaskStepDraft(liveState.stepDrafts, targetTaskId, targetStepId)
    const sentText = liveDraft.text
    const sentTextVersion = getTaskStepDraftVersion(
      liveState.stepDraftVersions,
      targetTaskId,
      targetStepId,
    )
    if (!canSubmitTaskStepDraft(targetSendMode, liveDraft)) return
    const trimmed = sentText.trim()
    setSending(true)
    try {
      if (targetSendMode === 'queue' && targetSessionId) {
        const clearSent = () =>
          useTasksStore.getState().clearStepDraft(targetTaskId, targetStepId, {
            mode: 'text-only',
            onlyIfTextEquals: sentText,
            onlyIfTextVersion: sentTextVersion,
          })
        const language = i18n.language
        await sendOnce({
          place: 'task-step',
          hostId: sessionHost(targetSessionId),
          scope: targetSessionId,
          sent: [trimmed, language],
          send: (requestId) =>
            host('sessions.queue', {
              sessionId: targetSessionId,
              content: [{ type: 'text', text: trimmed }],
              ...(language ? { language } : {}),
              requestId,
            }),
          onArrived: clearSent,
        })
        clearSent()
        toast(t('overview.toast.sent'))
      } else {
        const clearSent = () =>
          useTasksStore.getState().clearStepDraft(targetTaskId, targetStepId, {
            mode: 'all',
            onlyIfTextEquals: sentText,
            onlyIfTextVersion: sentTextVersion,
          })
        await sendOnce({
          place: 'task-retrigger',
          hostId: targetHostId,
          scope: targetTaskId,
          sent: [targetStepId, trimmed, []],
          send: (requestId) =>
            useTasksStore.getState().request(targetHostId, () =>
              hostAt(targetHostId, 'tasks.retriggerStep', {
                taskId: targetTaskId,
                stepId: targetStepId,
                ...(trimmed ? { text: trimmed } : {}),
                requestId,
              }),
            ),
          onArrived: clearSent,
        })
        clearSent()
        toast(t('tasks:workbench.retriggerSuccess', { step: stepLabel }), undefined, {
          tone: 'success',
        })
      }
    } catch (reason) {
      toast(sendErrorMessage(reason), undefined, { tone: 'warning' })
    } finally {
      setSending(false)
    }
  }

  return (
    <div className="k-ov-say" data-testid="overview-flow-composer">
      <input
        type="text"
        value={draft.text}
        disabled={off || sending}
        placeholder={placeholder}
        aria-label={placeholder}
        dir="auto"
        onChange={(e) => {
          if (!activeStepId) return
          useTasksStore.getState().setStepDraftText(task.id, activeStepId, e.target.value)
        }}
        onBlur={() => ime.reset()}
        onCompositionStart={() => ime.onCompositionStart()}
        onCompositionEnd={() => ime.onCompositionEnd()}
        onKeyDown={(e) => {
          if (shouldSubmitOnEnterKeyDown(e, { imeGuard: ime }) && canSend) {
            e.preventDefault()
            void handleSend()
          }
        }}
      />
      {canStop && (
        <button type="button" className="k-ov-stop-btn" onClick={onRequestStop}>
          {t('overview.actions.stop')}
        </button>
      )}
      <button
        type="button"
        className="k-ov-send-btn"
        disabled={!canSend}
        aria-label={t('inbox.reply.send')}
        onClick={() => void handleSend()}
      >
        <Icon icon={ArrowUp02Icon} size={15} stroke={2.2} />
      </button>
    </div>
  )
}
