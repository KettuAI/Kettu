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
import { Archive03Icon, CheckListIcon, MoreHorizontalIcon } from '@hugeicons/core-free-icons'
import { AnimatePresence } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { formatActivityWorkflowSummary, summarizeActivityWorkflow } from '@shared/activity-workflow'
import type { SessionSummary } from '@shared/agent-host'
import { completedKey } from '@shared/completed-selection'
import type { TaskSummary } from '@shared/workflow'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { useBotChannels } from '@renderer/features/bots/bot-page-model'
import { ChannelMark } from '@renderer/features/bots/channel-mark'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import { useNarrowWindow } from '@renderer/features/shell/narrow'
import { setTaskArchived, updateTask } from '@renderer/features/tasks/actions'
import { deepActiveElement, eventOriginTarget } from '@renderer/lib/affect-popover'
import { isOutOfReach } from '@renderer/lib/covered'
import { errorMessage } from '@renderer/lib/host'
import { queryProtectedOverlayLayers } from '@renderer/lib/protected-surface'
import { useBotChatOfSession } from '@renderer/stores/bot-pages'
import { useBotsStore } from '@renderer/stores/bots'
import {
  endCompletedSelection,
  setCompletedRows,
  startCompletedSelection,
  useCompletedSelection,
} from '@renderer/stores/completed-selection'
import { useOverlayStore } from '@renderer/stores/overlays'
import {
  dismissInterruptedSession,
  dismissInterruptedSessions,
  markSessionsRead,
  resumeInterruptedSession,
  useSessionsStore,
} from '@renderer/stores/sessions'
import { setSidebarView, sidebarInView, useViewStore } from '@renderer/stores/view'
import {
  activityContextText,
  activityRangeOrder,
  collectArchivableCompletedTargets,
  collectInterruptedSessionIds,
  collectUnreadSessionIds,
  collectUnreadTaskIds,
  completedPickOrder,
  shownBotChatSessionId,
  unreadIdsForOpen,
  type ActivityItem,
  type ActivitySession,
  type ActivityTask,
} from './activity-sessions'
import { archiveCompletedActivityBatch } from './archive-finished'
import { ActivityOrderContext, type CompletedPickKey } from './completed-pick-model'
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
const EMPTY_VISITED_IDS: ReadonlySet<string> = new Set()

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

/** Whether a menu, a dialog or a text field takes the Escape. Closed menus stay in the page, inert. */
function escapeTaken(event: KeyboardEvent): boolean {
  if (isEditableOrInteractiveTarget(eventOriginTarget(event) ?? deepActiveElement())) return true
  return [
    ...document.querySelectorAll(OPEN_POPUP_SELECTOR),
    ...queryProtectedOverlayLayers(OPEN_POPUP_SELECTOR),
  ].some((el) => !isOutOfReach(el) && el.checkVisibility({ visibilityProperty: true }))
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
  const narrow = useNarrowWindow()
  const sidebarVisible = useViewStore((s) => sidebarInView(s, narrow))
  const [visitedIds, setVisitedIds] = useState<ReadonlySet<string>>(EMPTY_VISITED_IDS)
  if (!sidebarVisible && visitedIds.size > 0) setVisitedIds(EMPTY_VISITED_IDS)
  const activeVisited = sidebarVisible ? visitedIds : EMPTY_VISITED_IDS
  const { items, showHost, activeIds, activeTaskIds } = useActivitySessions(activeVisited)
  const [archivingCompleted, setArchivingCompleted] = useState(false)
  const activeIdsRef = useRef(activeIds)
  const activeTaskIdsRef = useRef(activeTaskIds)
  useLayoutEffect(() => {
    activeIdsRef.current = activeIds
    activeTaskIdsRef.current = activeTaskIds
  }, [activeIds, activeTaskIds])

  // Leaving Activity is the last thing an Escape does, after an open menu or dialog, the selection
  // and a running turn. What is open is read before any handler closes it, and the press is taken
  // after every other handler on the window, whichever was added first.
  useEffect(() => {
    const leave = (event: KeyboardEvent) => {
      if (!event.defaultPrevented) setSidebarView('projects')
    }
    const onKeyDown = (event: KeyboardEvent) => {
      // A press stopped on its way never reached the listener it added.
      window.removeEventListener('keydown', leave)
      if (
        event.key !== 'Escape' ||
        event.defaultPrevented ||
        event.repeat ||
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
      if (escapeTaken(event)) return
      window.addEventListener('keydown', leave, { once: true })
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keydown', leave)
    }
  }, [])

  const selecting = useCompletedSelection((s) => s.active)
  // Before the page's own handlers: the Escape that ends selecting does nothing else, so it neither
  // stops the turn in front, closes the composer's tray nor leaves Activity.
  useEffect(() => {
    if (!selecting) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
      const view = useViewStore.getState()
      if (view.settings.open || view.searchOpen || view.renamingIn !== null) return
      if (escapeTaken(event)) return
      event.preventDefault()
      event.stopImmediatePropagation()
      endCompletedSelection()
    }
    window.addEventListener('keydown', onKeyDown, true)
    return () => window.removeEventListener('keydown', onKeyDown, true)
  }, [selecting])
  const itemsRef = useRef(items)
  useLayoutEffect(() => {
    itemsRef.current = items
  }, [items])
  const rangeOrder = useCallback(
    () => activityRangeOrder(itemsRef.current, useViewStore.getState().expandedParents),
    [],
  )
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
  const pickOrder = useMemo(() => completedPickOrder(completed), [completed])
  const pickable = useMemo(() => new Set(pickOrder), [pickOrder])
  useLayoutEffect(() => {
    setCompletedRows(pickOrder)
  }, [pickOrder])
  useEffect(() => () => setCompletedRows([]), [])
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

  const handleMarkAllRead = useCallback(() => {
    const sessionIds = collectUnreadSessionIds(completed, activeIdsRef.current)
    if (sessionIds.length > 0) void markSessionsRead(sessionIds)
    const taskIds = collectUnreadTaskIds(completed, activeTaskIdsRef.current)
    for (const taskId of taskIds) {
      void updateTask(taskId, { unread: false }).catch(() => {})
    }
  }, [completed])

  const handleArchiveAllCompleted = useCallback(() => {
    if (archivingCompleted || archivableCompleted.total === 0) return
    const { sessionIds, taskIds } = archivableCompleted
    setArchivingCompleted(true)
    void archiveCompletedActivityBatch({
      sessionIds,
      taskIds,
      archiveTask: (id) => setTaskArchived(id, true),
      unarchiveTask: (id) => setTaskArchived(id, false),
      t,
    }).finally(() => {
      setArchivingCompleted(false)
    })
  }, [archivingCompleted, archivableCompleted, t])

  const handleDismissAllInterrupted = useCallback(() => {
    if (dismissibleInterruptedIds.length === 0) return
    void dismissInterruptedSessions(dismissibleInterruptedIds)
  }, [dismissibleInterruptedIds])

  const handleOpenCompletedSession = useCallback(
    (item: ActivitySession, opened: SessionSummary, rolledUp: boolean) => {
      setVisitedIds((prev) => (prev.has(opened.id) ? prev : new Set([...prev, opened.id])))
      const ids = unreadIdsForOpen(item, opened, rolledUp, activeIdsRef.current)
      if (ids.length === 0) return
      void markSessionsRead(ids)
    },
    [],
  )

  const handleOpenCompletedTask = useCallback((item: ActivityTask, opened: TaskSummary) => {
    if (opened.unread) {
      void updateTask(opened.id, { unread: false }).catch(() => {})
    }
    const stepSessionIds = collectUnreadSessionIds([item], activeIdsRef.current, true)
    if (stepSessionIds.length > 0) void markSessionsRead(stepSessionIds)
  }, [])

  // Kept, or every render of the view would draw the section's rows as well.
  const canDismissInterrupted = dismissibleInterruptedIds.length > 0
  const interruptedAction = useMemo(
    () =>
      canDismissInterrupted ? (
        <button
          type="button"
          data-activity-dismiss-all=""
          onClick={handleDismissAllInterrupted}
          className="kettu-activity-section__action"
        >
          {t('activity.dismissAll')}
        </button>
      ) : undefined,
    [canDismissInterrupted, handleDismissAllInterrupted, t],
  )
  const canArchiveCompleted = archivableCompleted.total > 0
  const canSelectCompleted = pickOrder.length > 1
  const completedAction = useMemo(
    () =>
      selecting ? (
        <button
          type="button"
          data-activity-select-cancel=""
          onClick={endCompletedSelection}
          className="kettu-activity-section__action"
        >
          {t('activity.cancelSelect')}
        </button>
      ) : hasUnreadCompleted || canArchiveCompleted ? (
        <span className="flex flex-none items-center gap-0.5">
          {hasUnreadCompleted && (
            <button
              type="button"
              data-activity-mark-all-read=""
              onClick={handleMarkAllRead}
              className="kettu-activity-section__action"
            >
              {t('activity.markAllRead')}
            </button>
          )}
          {canArchiveCompleted && (
            <CompletedOverflowMenu
              canSelect={canSelectCompleted}
              disabled={archivingCompleted}
              onSelect={startCompletedSelection}
              onArchiveAll={handleArchiveAllCompleted}
            />
          )}
        </span>
      ) : undefined,
    [
      selecting,
      hasUnreadCompleted,
      canArchiveCompleted,
      canSelectCompleted,
      archivingCompleted,
      handleMarkAllRead,
      handleArchiveAllCompleted,
      t,
    ],
  )

  return (
    <section
      aria-label={t('activity.title')}
      data-sidebar-activity-view=""
      className="ui-as-side__group kettu-activity-view"
    >
      <div data-kettu-slot="sidebar-group" className="ui-as-side__label kettu-activity-head">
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
              rangeOrder={rangeOrder}
            />
          )}
          {interrupted.length > 0 && (
            <ActivitySection
              section="interrupted"
              scope={ACTIVITY_INTERRUPTED_GROUP}
              label={t('activity.interrupted')}
              items={interrupted}
              showHost={showHost}
              rangeOrder={rangeOrder}
              action={interruptedAction}
            />
          )}
          {running.length > 0 && (
            <ActivitySection
              section="running"
              scope={ACTIVITY_RUNNING_GROUP}
              label={t('activity.running')}
              items={running}
              showHost={showHost}
              rangeOrder={rangeOrder}
            />
          )}
          {completed.length > 0 && (
            <ActivitySection
              section="completed"
              scope={ACTIVITY_COMPLETED_GROUP}
              label={t('activity.completed')}
              items={completed}
              pickable={pickable}
              selecting={selecting}
              showHost={showHost}
              rangeOrder={rangeOrder}
              onOpenSession={handleOpenCompletedSession}
              onOpenTask={handleOpenCompletedTask}
              action={completedAction}
            />
          )}
        </div>
      )}
    </section>
  )
}

function CompletedOverflowMenu({
  canSelect,
  disabled,
  onSelect,
  onArchiveAll,
}: {
  canSelect: boolean
  disabled: boolean
  onSelect: () => void
  onArchiveAll: () => void
}) {
  const { t } = useTranslation('sidebar')
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            disabled={disabled}
            data-activity-completed-more=""
            title={t('activity.completedMore')}
            aria-label={t('activity.completedMore')}
            className="kettu-activity-section__action kettu-activity-section__action--icon"
          />
        }
      >
        <Glyph icon={MoreHorizontalIcon} size={14} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" sideOffset={4} className="min-w-40">
        {canSelect && (
          <DropdownMenuItem disabled={disabled} data-activity-select="" onClick={onSelect}>
            <MenuGlyph icon={CheckListIcon} />
            {t('activity.select')}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          disabled={disabled}
          data-activity-archive-all=""
          aria-label={t('activity.archiveAllCompleted')}
          onClick={onArchiveAll}
        >
          <MenuGlyph icon={Archive03Icon} />
          {t('activity.archiveAll')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const ActivitySection = memo(function ActivitySection({
  section,
  scope,
  label,
  items,
  showHost,
  rangeOrder,
  pickable,
  selecting = false,
  action,
  onOpenSession,
  onOpenTask,
}: {
  section: 'waiting' | 'interrupted' | 'running' | 'completed'
  scope: string
  label: string
  items: readonly ActivityItem[]
  showHost: boolean
  /** Reads the whole list's rows in order, for a Shift-click range. */
  rangeOrder: () => readonly string[]
  /** The keys of the rows its selection may pick; only Completed has one. */
  pickable?: ReadonlySet<string>
  selecting?: boolean
  action?: ReactNode
  onOpenSession?: (item: ActivitySession, opened: SessionSummary, rolledUp: boolean) => void
  onOpenTask?: (item: ActivityTask, opened: TaskSummary) => void
}) {
  const pickKeyOf = (item: ActivityItem): CompletedPickKey => {
    if (!pickable) return undefined
    const key = completedKey(item.kind, item.id)
    return pickable.has(key) ? key : null
  }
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
      {/* A tree while selecting, for its rows' aria-selected: the page's Escape and number keys take
          a listbox for an open popup. */}
      <ul
        role={selecting ? 'tree' : undefined}
        aria-label={selecting ? label : undefined}
        aria-multiselectable={selecting || undefined}
        className="flex flex-col"
      >
        <ActivityOrderContext value={rangeOrder}>
          <RenameScope value={scope}>
            <AnimatePresence initial={false}>
              {items.map((item) =>
                item.kind === 'task' ? (
                  <ActivityTaskItem
                    key={`task:${item.id}`}
                    item={item}
                    pickKey={pickKeyOf(item)}
                    showHost={showHost}
                    onOpenTask={onOpenTask}
                  />
                ) : (
                  <ActivitySessionItem
                    key={item.id}
                    item={item}
                    pickKey={pickKeyOf(item)}
                    showHost={showHost}
                    onOpenSession={onOpenSession}
                  />
                ),
              )}
            </AnimatePresence>
          </RenameScope>
        </ActivityOrderContext>
        <GroupRenameHints scope={scope} />
      </ul>
    </div>
  )
})

const ActivityTaskItem = memo(function ActivityTaskItem({
  item,
  pickKey,
  showHost,
  onOpenTask,
}: {
  item: ActivityTask
  pickKey: CompletedPickKey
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
  return (
    <TaskRow
      task={item.task}
      context={context}
      footer={footer}
      onOpen={onOpen}
      pickKey={pickKey}
      flat
    />
  )
})

const ActivitySessionItem = memo(function ActivitySessionItem({
  item,
  pickKey,
  showHost,
  onOpenSession,
}: {
  item: ActivitySession
  pickKey: CompletedPickKey
  showHost: boolean
  onOpenSession?: (item: ActivitySession, opened: SessionSummary, rolledUp: boolean) => void
}) {
  if (item.botRole === 'main' && item.botId) {
    return (
      <BotMainActivityItem
        item={item}
        botId={item.botId}
        pickKey={pickKey}
        showHost={showHost}
        onOpenSession={onOpenSession}
      />
    )
  }
  return (
    <StandardOrBotWorkActivityItem
      item={item}
      pickKey={pickKey}
      showHost={showHost}
      onOpenSession={onOpenSession}
    />
  )
})

/** Bot 主对话活动行：左侧展示 Bot 折纸头像，副标题区分外部渠道或内置 Bot 对话。 */
const BotMainActivityItem = memo(function BotMainActivityItem({
  item,
  botId,
  pickKey,
  showHost,
  onOpenSession,
}: {
  item: ActivitySession
  botId: string
  pickKey: CompletedPickKey
  showHost: boolean
  onOpenSession?: (item: ActivitySession, opened: SessionSummary, rolledUp: boolean) => void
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
        ? (opened: SessionSummary, rolledUp = false) =>
            onOpenSession(itemRef.current, opened, rolledUp)
        : undefined,
    [onOpenSession],
  )
  const bot = useBotsStore((s) => s.byId[botId])
  const channels = useBotChannels(botId)
  const chat = useBotChatOfSession(bot, item.node.summary.id)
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
      pickKey={pickKey}
      asBot
    />
  )
})

/** 普通项目会话与 Bot 工作会话活动行：bot_work 左侧保持 Agent 标志，副标题前置 12px 迷你 Bot 头像且遵循只读保护。 */
const StandardOrBotWorkActivityItem = memo(function StandardOrBotWorkActivityItem({
  item,
  pickKey,
  showHost,
  onOpenSession,
}: {
  item: ActivitySession
  pickKey: CompletedPickKey
  showHost: boolean
  onOpenSession?: (item: ActivitySession, opened: SessionSummary, rolledUp: boolean) => void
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
        ? (opened: SessionSummary, rolledUp = false) =>
            onOpenSession(itemRef.current, opened, rolledUp)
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
      pickKey={pickKey}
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
        <p role="alert" className="text-[calc(11px*var(--ui-scale))] leading-4 text-danger">
          {error}
        </p>
      )}
    </div>
  )
}
