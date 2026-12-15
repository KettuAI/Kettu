import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { AnimatePresence } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { formatActivityWorkflowSummary, summarizeActivityWorkflow } from '@shared/activity-workflow'
import type { SessionSummary } from '@shared/agent-host'
import { botChatOfSession } from '@shared/bots'
import type { TaskSummary } from '@shared/workflow'
import { archiveMany, unarchiveSession } from '@renderer/app/actions'
import { toast } from '@renderer/components/ui/toast'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { useBotChannels } from '@renderer/features/bots/bot-page-model'
import { ChannelMark } from '@renderer/features/bots/channel-mark'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { updateTask } from '@renderer/features/tasks/actions'
import { deepActiveElement, eventOriginTarget } from '@renderer/lib/affect-popover'
import { errorMessage, host } from '@renderer/lib/host'
import { queryProtectedOverlayLayers } from '@renderer/lib/protected-surface'
import { useBotsStore } from '@renderer/stores/bots'
import { useOverlayStore } from '@renderer/stores/overlays'
import {
  dismissInterruptedSession,
  dismissInterruptedSessions,
  markSessionsRead,
  resumeInterruptedSession,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { setSidebarView, useViewStore } from '@renderer/stores/view'
import {
  activityContextText,
  collectArchivableCompletedTargets,
  collectInterruptedSessionIds,
  collectUnreadSessionIds,
  collectUnreadTaskIds,
  shownBotChatSessionId,
  unreadIdsForOpen,
  type ActivityItem,
  type ActivitySession,
  type ActivityTask,
} from './activity-sessions'
import { useHostLabel } from './host-label'
import { GroupRenameHints } from './rename-hints'
import { RenameScope } from './rename-scope'
import { SessionRow } from './session-row'
import { setSidebarTabStopKey } from './tab-stop-store'
import { TaskRow } from './task-row'
import { useActivitySessions } from './use-activity-sessions'

const ACTIVITY_WAITING_GROUP = 'activity:waiting'
const ACTIVITY_INTERRUPTED_GROUP = 'activity:interrupted'
const ACTIVITY_RUNNING_GROUP = 'activity:running'
const ACTIVITY_COMPLETED_GROUP = 'activity:completed'

const OPEN_POPUP_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [aria-haspopup][aria-expanded="true"]'

function isEditableOrInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT' ||
    target.isContentEditable
  ) {
    return true
  }
  return target.closest('.cm-editor, .ProseMirror, .xterm') !== null
}

async function setTaskArchived(taskId: string, archived: boolean): Promise<void> {
  const view = await host('tasks.update', { taskId, archived })
  useTasksStore.getState().receive(view, useTasksStore.getState().hosts[taskId] ?? null)
}

function useStableSlice<T>(next: T[]): T[] {
  const [kept, setKept] = useState({ from: next, list: next })
  if (kept.from === next) return kept.list
  const same =
    kept.list.length === next.length && kept.list.every((item, index) => item === next[index])
  const list = same ? kept.list : next
  setKept({ from: next, list })
  return list
}

/**
 * Focused sidebar list showing non-archived sessions that need attention, were interrupted by a
 * restart/update/crash, are actively running, or completed a run and await archiving.
 */
export function ActivityView() {
  const { t } = useTranslation('sidebar')
  const { items, showHost, activeIds, activeTaskIds } = useActivitySessions()
  const [archivingCompleted, setArchivingCompleted] = useState(false)
  const activeIdsRef = useRef(activeIds)
  useLayoutEffect(() => {
    activeIdsRef.current = activeIds
  }, [activeIds])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.isComposing ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        event.shiftKey
      ) {
        return
      }
      const view = useViewStore.getState()
      if (
        view.sidebarView !== 'activity' ||
        view.settings.open ||
        view.searchOpen ||
        view.renamingIn !== null ||
        view.sidebarPeek === 'open'
      ) {
        return
      }
      if (Object.keys(useOverlayStore.getState().holding).length > 0) return
      if (isEditableOrInteractiveTarget(eventOriginTarget(event) ?? deepActiveElement())) return
      if (
        document.querySelector(OPEN_POPUP_SELECTOR) !== null ||
        queryProtectedOverlayLayers(OPEN_POPUP_SELECTOR).length > 0
      ) {
        return
      }
      setSidebarView('projects')
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
  const shownDirectId = useViewStore((s) => {
    if (s.settings.open) return null
    if (s.main.kind === 'session') return s.main.sessionId
    if (s.main.kind === 'task') return s.main.taskId
    return null
  })
  const shownBotId = useViewStore((s) =>
    !s.settings.open && s.main.kind === 'bot' ? s.main.botId : null,
  )
  const shownBotSessionId = useBotsStore((s) =>
    shownBotId ? shownBotChatSessionId(s.byId[shownBotId], s.chatShown) : null,
  )
  const shownId = shownDirectId ?? shownBotSessionId

  const waiting = useStableSlice(
    useMemo(() => items.filter((item) => item.bucket === 'waiting'), [items]),
  )
  const interrupted = useStableSlice(
    useMemo(() => items.filter((item) => item.bucket === 'interrupted'), [items]),
  )
  const dismissibleInterruptedIds = useMemo(
    () => collectInterruptedSessionIds(interrupted),
    [interrupted],
  )
  const running = useStableSlice(
    useMemo(
      () => items.filter((item) => item.bucket === 'running' || item.bucket === 'background'),
      [items],
    ),
  )
  const completed = useStableSlice(
    useMemo(() => items.filter((item) => item.bucket === 'completed'), [items]),
  )
  const archivableCompleted = useMemo(
    () => collectArchivableCompletedTargets(completed),
    [completed],
  )
  const hasUnreadCompleted = useMemo(
    () =>
      collectUnreadSessionIds(completed, activeIds).length > 0 ||
      collectUnreadTaskIds(completed, activeTaskIds).length > 0,
    [completed, activeIds, activeTaskIds],
  )

  const tabStopId = useMemo(() => {
    if (items.length === 0) return null
    if (shownId && items.some((item) => item.id === shownId)) return shownId
    return items[0]!.id
  }, [items, shownId])
  const tabStopKeyValue = tabStopId ? `session:${tabStopId}` : ''
  useLayoutEffect(() => {
    setSidebarTabStopKey(tabStopKeyValue)
  }, [tabStopKeyValue])

  const handleMarkAllRead = () => {
    const sessionIds = collectUnreadSessionIds(completed, activeIds)
    if (sessionIds.length > 0) void markSessionsRead(sessionIds)
    const taskIds = collectUnreadTaskIds(completed, activeTaskIds)
    for (const taskId of taskIds) {
      void updateTask(taskId, { unread: false }).catch(() => {})
    }
  }

  const handleArchiveAllCompleted = () => {
    if (archivingCompleted || archivableCompleted.total === 0) return
    const { sessionIds, taskIds, total } = archivableCompleted
    setArchivingCompleted(true)
    void Promise.all([
      archiveMany(sessionIds, true),
      Promise.allSettled(taskIds.map((id) => setTaskArchived(id, true))),
    ])
      .then(([sessionResults, taskResults]) => {
        const results = [...sessionResults, ...taskResults]
        const doneSessions: string[] = []
        const doneTasks: string[] = []
        let firstError: string | null = null
        results.forEach((result, index) => {
          if (result.status === 'fulfilled') {
            if (index < sessionIds.length) doneSessions.push(sessionIds[index]!)
            else doneTasks.push(taskIds[index - sessionIds.length]!)
          } else if (firstError === null) {
            firstError = errorMessage(result.reason)
          }
        })
        const doneCount = doneSessions.length + doneTasks.length
        if (doneCount === 0) {
          if (firstError) toast(firstError, undefined, { tone: 'warning' })
          return
        }
        const message = firstError
          ? t('activity.archivedSome', { done: doneCount, total, error: firstError })
          : t('activity.archivedCompleted', { count: doneCount })
        toast(
          message,
          {
            label: t('row.undo'),
            onClick: () => {
              void Promise.allSettled([
                ...doneSessions.map((id) => unarchiveSession(id)),
                ...doneTasks.map((id) => setTaskArchived(id, false)),
              ]).then((undoResults) => {
                const failed = undoResults.find(
                  (item): item is PromiseRejectedResult => item.status === 'rejected',
                )
                if (failed) toast(errorMessage(failed.reason), undefined, { tone: 'warning' })
              })
            },
          },
          firstError ? { tone: 'warning' } : undefined,
        )
      })
      .finally(() => {
        setArchivingCompleted(false)
      })
  }

  const handleDismissAllInterrupted = () => {
    if (dismissibleInterruptedIds.length === 0) return
    void dismissInterruptedSessions(dismissibleInterruptedIds)
  }

  const handleOpenCompletedSession = useCallback(
    (item: ActivitySession, opened: SessionSummary) => {
      const ids = unreadIdsForOpen(item, opened, activeIdsRef.current)
      if (ids.length === 0) return
      void markSessionsRead(ids)
    },
    [],
  )

  const handleOpenCompletedTask = useCallback((item: ActivityTask, opened: TaskSummary) => {
    if (opened.unread) {
      void updateTask(opened.id, { unread: false }).catch(() => {})
    }
    const stepSessionIds = collectUnreadSessionIds([item], activeIdsRef.current)
    if (stepSessionIds.length > 0) void markSessionsRead(stepSessionIds)
  }, [])

  return (
    <section
      aria-label={t('activity.title')}
      data-sidebar-activity-view=""
      className="ui-as-side__group kettu-activity-view"
    >
      <div className="ui-as-side__label kettu-activity-head">
        <span className="kettu-activity-head__title">
          <span>{t('activity.title')}</span>
          {items.length > 0 && <span className="tabular-nums">{items.length}</span>}
        </span>
      </div>

      {items.length === 0 ? (
        <div className="kettu-activity-empty" data-activity-empty="">
          <p className="kettu-activity-empty__title">{t('activity.emptyTitle')}</p>
          <p className="kettu-activity-empty__body">{t('activity.emptyBody')}</p>
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {waiting.length > 0 && (
            <ActivitySection
              section="waiting"
              scope={ACTIVITY_WAITING_GROUP}
              label={t('activity.waiting')}
              items={waiting}
              showHost={showHost}
            />
          )}
          {interrupted.length > 0 && (
            <ActivitySection
              section="interrupted"
              scope={ACTIVITY_INTERRUPTED_GROUP}
              label={t('activity.interrupted')}
              items={interrupted}
              showHost={showHost}
              action={
                dismissibleInterruptedIds.length > 0 ? (
                  <button
                    type="button"
                    data-activity-dismiss-all=""
                    onClick={handleDismissAllInterrupted}
                    className="kettu-activity-section__action"
                  >
                    {t('activity.dismissAll')}
                  </button>
                ) : undefined
              }
            />
          )}
          {running.length > 0 && (
            <ActivitySection
              section="running"
              scope={ACTIVITY_RUNNING_GROUP}
              label={t('activity.running')}
              items={running}
              showHost={showHost}
            />
          )}
          {completed.length > 0 && (
            <ActivitySection
              section="completed"
              scope={ACTIVITY_COMPLETED_GROUP}
              label={t('activity.completed')}
              items={completed}
              showHost={showHost}
              onOpenSession={handleOpenCompletedSession}
              onOpenTask={handleOpenCompletedTask}
              action={
                archivableCompleted.total > 0 ? (
                  <button
                    type="button"
                    disabled={archivingCompleted}
                    data-activity-archive-all=""
                    title={t('activity.archiveAllCompleted')}
                    aria-label={t('activity.archiveAllCompleted')}
                    onClick={handleArchiveAllCompleted}
                    className="kettu-activity-section__action"
                  >
                    {t('activity.archiveAll')}
                  </button>
                ) : hasUnreadCompleted ? (
                  <button
                    type="button"
                    data-activity-mark-all-read=""
                    onClick={handleMarkAllRead}
                    className="kettu-activity-section__action"
                  >
                    {t('activity.markAllRead')}
                  </button>
                ) : undefined
              }
            />
          )}
        </div>
      )}
    </section>
  )
}

const ActivitySection = memo(function ActivitySection({
  section,
  scope,
  label,
  items,
  showHost,
  action,
  onOpenSession,
  onOpenTask,
}: {
  section: 'waiting' | 'interrupted' | 'running' | 'completed'
  scope: string
  label: string
  items: readonly ActivityItem[]
  showHost: boolean
  action?: ReactNode
  onOpenSession?: (item: ActivitySession, opened: SessionSummary) => void
  onOpenTask?: (item: ActivityTask, opened: TaskSummary) => void
}) {
  return (
    <div
      role="group"
      aria-label={label}
      data-activity-section={section}
      className="kettu-activity-section"
    >
      <div className="kettu-activity-section__label">
        <span className="kettu-activity-section__heading">
          <span>{label}</span>
          <span className="tabular-nums">{items.length}</span>
        </span>
        {action}
      </div>
      <ul className="flex flex-col">
        <RenameScope value={scope}>
          <AnimatePresence initial={false}>
            {items.map((item) =>
              item.kind === 'task' ? (
                <ActivityTaskItem
                  key={`task:${item.id}`}
                  item={item}
                  showHost={showHost}
                  onOpenTask={onOpenTask}
                />
              ) : (
                <ActivitySessionItem
                  key={item.id}
                  item={item}
                  showHost={showHost}
                  onOpenSession={onOpenSession}
                />
              ),
            )}
          </AnimatePresence>
        </RenameScope>
        <GroupRenameHints scope={scope} />
      </ul>
    </div>
  )
})

const ActivityTaskItem = memo(function ActivityTaskItem({
  item,
  showHost,
  onOpenTask,
}: {
  item: ActivityTask
  showHost: boolean
  onOpenTask?: (item: ActivityTask, opened: TaskSummary) => void
}) {
  const { t } = useTranslation('sidebar')
  const hostName = useHostLabel(item.hostId)
  const itemRef = useRef(item)
  useLayoutEffect(() => {
    itemRef.current = item
  }, [item])
  const onOpen = useMemo(
    () => (onOpenTask ? (opened: TaskSummary) => onOpenTask(itemRef.current, opened) : undefined),
    [onOpenTask],
  )
  const workflowSummary = useSessionsStore(
    useShallow((s) => summarizeActivityWorkflow(item.task, item.stepSessions, s.byId)),
  )
  const progressText = formatActivityWorkflowSummary(workflowSummary, item.task.status, {
    needsApproval: t('activity.workflowNeedsApproval'),
    needsApprovalStep: (step, completed, total) =>
      t('activity.workflowNeedsApprovalStep', { step, completed, total }),
    needsApprovalProgress: (completed, total) =>
      t('activity.workflowNeedsApprovalProgress', { completed, total }),
    progress: (completed, total) => t('activity.workflowProgress', { completed, total }),
    completed: (completed, total) => t('activity.workflowCompleted', { completed, total }),
  })
  const context = activityContextText(item, {
    noProjectLabel: t('project.noProject'),
    progressText,
    hostName,
    showHost,
    separator: t('activity.separator'),
  })
  const interruptedStep =
    item.bucket === 'interrupted'
      ? item.stepSessions.find((session) => session.interrupted != null)
      : undefined
  const footer = useMemo(
    () => (interruptedStep ? <InterruptedRowActions summary={interruptedStep} /> : undefined),
    [interruptedStep],
  )
  return <TaskRow task={item.task} context={context} footer={footer} onOpen={onOpen} flat />
})

const ActivitySessionItem = memo(function ActivitySessionItem({
  item,
  showHost,
  onOpenSession,
}: {
  item: ActivitySession
  showHost: boolean
  onOpenSession?: (item: ActivitySession, opened: SessionSummary) => void
}) {
  if (item.botRole === 'main' && item.botId) {
    return (
      <BotMainActivityItem
        item={item}
        botId={item.botId}
        showHost={showHost}
        onOpenSession={onOpenSession}
      />
    )
  }
  return (
    <StandardOrBotWorkActivityItem item={item} showHost={showHost} onOpenSession={onOpenSession} />
  )
})

/** Bot 主对话活动行：左侧展示 Bot 折纸头像，副标题区分外部渠道或内置 Bot 对话。 */
const BotMainActivityItem = memo(function BotMainActivityItem({
  item,
  botId,
  showHost,
  onOpenSession,
}: {
  item: ActivitySession
  botId: string
  showHost: boolean
  onOpenSession?: (item: ActivitySession, opened: SessionSummary) => void
}) {
  const { t } = useTranslation('sidebar')
  const hostName = useHostLabel(item.hostId)
  const itemRef = useRef(item)
  useLayoutEffect(() => {
    itemRef.current = item
  }, [item])
  const onOpen = useMemo(
    () =>
      onOpenSession
        ? (opened: SessionSummary) => onOpenSession(itemRef.current, opened)
        : undefined,
    [onOpenSession],
  )
  const bot = useBotsStore((s) => s.byId[botId])
  const channels = useBotChannels(botId)
  const chat = bot ? botChatOfSession(bot, item.node.summary.id) : null
  const channelView = chat?.channel
    ? channels.find((ch) => ch.channelKey === chat.channel!.channelKey)
    : undefined
  const channelLabel = chat?.channel
    ? channelView?.shortLabel.trim() || chat.channel.channelKey
    : null
  const context = activityContextText(item, {
    noProjectLabel: t('project.noProject'),
    botLabel: t('activity.botLabel'),
    channelLabel,
    hostName,
    showHost,
    separator: t('activity.separator'),
  })
  const hasChannel = Boolean(chat?.channel)
  const contextIcon = useMemo(
    () => (hasChannel ? <ChannelMark channel={channelView} size={11} /> : undefined),
    [hasChannel, channelView],
  )
  const interruptedSummary =
    item.bucket === 'interrupted' && item.node.summary.interrupted ? item.node.summary : null
  const footer = useMemo(
    () => (interruptedSummary ? <InterruptedRowActions summary={interruptedSummary} /> : undefined),
    [interruptedSummary],
  )
  return (
    <SessionRow
      node={item.node}
      context={context}
      contextIcon={contextIcon}
      footer={footer}
      onOpen={onOpen}
      asBot
    />
  )
})

/** 普通项目会话与 Bot 工作会话活动行：bot_work 左侧保持 Agent 标志，副标题前置 12px 迷你 Bot 头像且遵循只读保护。 */
const StandardOrBotWorkActivityItem = memo(function StandardOrBotWorkActivityItem({
  item,
  showHost,
  onOpenSession,
}: {
  item: ActivitySession
  showHost: boolean
  onOpenSession?: (item: ActivitySession, opened: SessionSummary) => void
}) {
  const { t } = useTranslation('sidebar')
  const hostName = useHostLabel(item.hostId)
  const itemRef = useRef(item)
  useLayoutEffect(() => {
    itemRef.current = item
  }, [item])
  const onOpen = useMemo(
    () =>
      onOpenSession
        ? (opened: SessionSummary) => onOpenSession(itemRef.current, opened)
        : undefined,
    [onOpenSession],
  )
  const botOwner = useBotsStore((s) =>
    item.botRole === 'work' && item.botId ? s.byId[item.botId] : undefined,
  )
  const context = activityContextText(item, {
    noProjectLabel: t('project.noProject'),
    botLabel: t('activity.botLabel'),
    hostName,
    showHost,
    separator: t('activity.separator'),
  })
  const isBotWork = item.botRole === 'work'
  const botAvatar = isBotWork ? botOwner?.avatar : undefined
  const botOwnerName = isBotWork ? botOwner?.name : undefined
  const botOwnerId = isBotWork ? botOwner?.id : undefined
  const contextIcon = useMemo(
    () =>
      botOwnerId && botOwnerName !== undefined && botAvatar !== undefined ? (
        <BotAvatar
          avatar={botAvatar}
          name={botOwnerName}
          botId={botOwnerId}
          size={12}
          surface="sidebar"
        />
      ) : undefined,
    [botAvatar, botOwnerName, botOwnerId],
  )
  // bot_work is read-only for users, so omit host-mutating Continue / Dismiss actions.
  const interruptedSummary =
    item.bucket === 'interrupted' &&
    item.node.summary.interrupted &&
    item.node.summary.origin !== 'bot_work'
      ? item.node.summary
      : null
  const footer = useMemo(
    () => (interruptedSummary ? <InterruptedRowActions summary={interruptedSummary} /> : undefined),
    [interruptedSummary],
  )
  return (
    <SessionRow
      node={item.node}
      context={context}
      contextIcon={contextIcon}
      statusOverride={item.botRole === 'work' ? item.status : undefined}
      footer={footer}
      onOpen={onOpen}
    />
  )
})

function InterruptedRowActions({ summary }: { summary: SessionSummary }) {
  const { t } = useTranslation('sidebar')
  const [resuming, setResuming] = useState(false)
  const [dismissing, setDismissing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const busy = resuming || dismissing
  const canResume =
    summary.worktree?.state !== 'gone' &&
    summary.status !== 'failed' &&
    summary.status !== 'auth_required'

  const handleContinue = () => {
    if (busy || !canResume) return
    setResuming(true)
    setError(null)
    void resumeInterruptedSession(summary.id)
      .then((result) => {
        if (!result.resumed) setResuming(false)
      })
      .catch((cause: unknown) => {
        setError(errorMessage(cause))
        setResuming(false)
      })
  }

  const handleDismiss = () => {
    if (busy) return
    setDismissing(true)
    setError(null)
    void dismissInterruptedSession(summary.id).catch((cause: unknown) => {
      setError(errorMessage(cause))
      setDismissing(false)
    })
  }

  return (
    <div
      className="kettu-activity-interrupted-actions"
      data-activity-interrupted-actions={summary.id}
    >
      <div className="flex items-center gap-1.5">
        {canResume && (
          <button
            type="button"
            disabled={busy}
            data-activity-continue={summary.id}
            onClick={handleContinue}
            className="kettu-activity-interrupted-actions__btn kettu-activity-interrupted-actions__btn--primary"
          >
            {resuming && <TurnDots phase="thinking" />}
            <span>{t(resuming ? 'activity.continuing' : 'activity.continue')}</span>
          </button>
        )}
        <button
          type="button"
          disabled={busy}
          data-activity-dismiss={summary.id}
          onClick={handleDismiss}
          className="kettu-activity-interrupted-actions__btn"
        >
          {t('activity.dismiss')}
        </button>
      </div>
      {error && (
        <p role="alert" className="text-[11px] leading-4 text-danger">
          {error}
        </p>
      )}
    </div>
  )
}
