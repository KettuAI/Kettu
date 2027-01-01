import { lazyPart } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { SessionClock } from '@renderer/features/reminders/row-clock'
import { usePendingReminder } from '@renderer/stores/reminders'
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react'
import {
  Archive03Icon,
  ArrowDown01Icon,
  ArrowRight01Icon,
  BubbleChatIcon,
  Copy01Icon,
  Delete02Icon,
  LinkSquare02Icon,
  MoreHorizontalIcon,
  PinIcon,
  UserIcon,
} from '@hugeicons/core-free-icons'
import { AnimatePresence, motion, useReducedMotionConfig } from 'motion/react'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { SessionPullRequest, SessionSummary } from '@shared/agent-host'
import { isGloballyPinned, isProjectPinned, sessionPinScope } from '@shared/session-pin'
import { isStoppedWorkflowStepsExpanded } from '@shared/sidebar-collapsed'
import { planPinMenu } from '@shared/sidebar-pin-model'
import { nodeHasDraft } from '@shared/sidebar-drafts'
import { taskStepPlace } from '@shared/task-steps'
import type { TaskSummary, TaskView } from '@shared/workflow'
import { allTaskStepSessionIds } from '@shared/workflow-step-rows'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from '@renderer/components/ui/context-menu'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@renderer/components/ui/hover-card'
import { copySessionId } from '@renderer/lib/clipboard'
import { Glyph, MenuGlyph } from '@renderer/features/shell/glyph'
import {
  latestRound,
  openStepSession,
  stepRowStatus,
  taskRowStatus,
} from '@renderer/features/tasks/model'
import { StepTitleDisplay } from '@renderer/features/tasks/step-title'
import { useStepTitleParts } from '@renderer/features/tasks/use-step-title'
import { TaskCard } from '@renderer/features/tasks/task-card'
import { badgeInUse } from './row-badges'
import { RowToolTooltip } from './row-tool-tooltip'
import {
  hasSessionIndicator,
  joinBackground,
  rowStatus,
  useQuotaBack,
  type RowStatus,
} from './row-status'
import { opens } from '@renderer/features/theme-components/active'
import { drawnKey, useThemeComponent } from '@renderer/features/theme-components/hooks'
import { MenuPress, ThemedControl } from '@renderer/features/theme-components/themed-control'
import { SidebarFold } from './sidebar-fold'
import { ThemedRowMenu } from './themed-row-menu'
import { statusFields } from './themed-rows'
import { archiveTask } from '@renderer/features/tasks/actions'
import { CancelTaskDialog, TaskMenuItems, TaskTitleField } from '@renderer/features/tasks/task-menu'
import { TaskRing } from '@renderer/features/tasks/task-ring'
import { useTaskSessions, useTaskView } from '@renderer/features/tasks/use-task'
import { navigateToWorkflowOrigin } from '@renderer/features/tasks/workflow-stop'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isMac } from '@renderer/lib/platform'
import { cn } from '@renderer/lib/utils'
import { isAway, useOtherHost } from '@renderer/stores/hosts'
import { hostSupportsSidebarPins, useProjectsStore } from '@renderer/stores/projects'
import { sessionTitle, useSessionsStore, type SessionNode } from '@renderer/stores/sessions'
import { startedSteps, type StepRow } from '@renderer/stores/tasks'
import { useTaskDragSource } from '@renderer/features/split/session-drag-model'
import {
  SIDEBAR_SORT_LAYOUT_TRANSITION,
  SIDEBAR_SORT_LAYOUT_TRANSITION_INSTANT,
  useSidebarRowSortState,
} from '@renderer/features/split/sidebar-reorder'
import { openSession, openTask, useViewStore } from '@renderer/stores/view'
import { useDraftedSelector, useHasSessionDraft } from '@renderer/features/session/composer/drafts'
import { CompletedPickMark } from './completed-pick'
import { useCompletedPick, type CompletedPickKey } from './completed-pick-model'
import { RemoteHostPill } from './host-pill'
import { resolveRemoteHostPill } from './host-pill-model'
import { useHostLabel } from './host-label'
import { HoverPinButton } from './hover-pin-button'
import { runPinTask, useHasHostLayer } from './pin-actions'
import { RenameHints } from './rename-hints'
import { useRenameHints } from './rename-scope'
import { isReturning, rowVariants } from './row-exit'
import { SessionCard } from './session-card'
import { SessionRow } from './session-row'
import { cacheGone, useGoneLabel, useSessionCache, type SessionCache } from './session-cache'
import { RowBody, RowEnd, SessionIndicator } from './session-indicator'
import { DeleteSessionDialog, SessionMenuItems } from './session-menu-lazy'
import { MenuWhat } from './sidebar-menu-parts'
import { runSessionMenuAccelerator } from './session-menu-model'
import { sessionPullRequests } from './session-prs'
import {
  INDENT_PAD,
  NESTED_STEP,
  ROW_PAD,
  sidebarRowToolCount,
  TREE_LINE_OFFSET,
} from '@shared/sidebar-tree'
import { TreeLine } from './tree-line'
import { PullRequestsBadge } from './pr-badge'
import { useIsSessionTabStop } from './tab-stop-store'
import { useHoverOutputsPrefetch, useSessionPrefetch } from './use-hover-prefetch'
import { useRenaming } from './use-renaming'
import { RowHostName } from './row-host-name'
import { useStatusPreviewGate } from './status/preview-intent'

const DeleteTasksDialog = lazyPart(() =>
  import('@renderer/features/tasks/delete-task-dialog').then((module) => ({
    default: module.DeleteTasksDialog,
  })),
)

const NOOP = () => {}
const openNestedSession = (session: SessionSummary) => openSession(session.id, session.projectPath)

function subscribeViewAndSessions(listener: () => void): () => void {
  const unsubView = useViewStore.subscribe(listener)
  const unsubSessions = useSessionsStore.subscribe(listener)
  return () => {
    unsubView()
    unsubSessions()
  }
}

/** Ring segments grow in this long after a task starts, as its row takes its session's place. */
const FRESH_MS = 2_000

/**
 * A task in its project, as a session's row: the caret, its progress ring in place of an agent's
 * mark, its title, the pull requests of its branch and the session row's one status slot over the
 * task and its steps. The conversation it started from, `origin`, hangs first under it as Started
 * here, its started steps after it as sub-sessions do, each with its agent's mark; folded, it shows
 * which step it is on where a session counts its sub-sessions. The task in front is expanded and
 * the others folded, until the user folds or unfolds one.
 */
export const TaskRow = memo(function TaskRow({
  task,
  origin,
  tabStopDisabled = false,
  showHost = false,
  context,
  footer,
  onOpen,
  indent = false,
  flat = false,
  sortGroupKey,
  pastLimit = false,
  pickKey,
}: {
  task: TaskSummary
  origin?: SessionNode
  tabStopDisabled?: boolean
  showHost?: boolean
  /** 标题下方的次级上下文行（如活动视图中的项目与主机名）。 */
  context?: string
  /** 渲染在行按钮下方、列表项内部的扩展操作区（如被中断任务的快捷按钮）。 */
  footer?: ReactNode
  /** 点击打开任务页后的回调（例如活动视图中清除未读标记）。 */
  onOpen?: (task: TaskSummary) => void
  indent?: boolean
  /** In Needs you, where a row stands alone, without its steps. */
  flat?: boolean
  /** Sortable sidebar group key when this task row can be reordered by dragging. */
  sortGroupKey?: string
  /** True when rendered past a collapsed group's 5-row limit (excluded from drag shifts). */
  pastLimit?: boolean
  /** The row's key in Completed's selection, where a click picks it while selecting. */
  pickKey?: CompletedPickKey
}) {
  const { t } = useTranslation(['tasks', 'sidebar'])
  const { selecting, pickable, picked: completedPicked, pick } = useCompletedPick(pickKey)
  const hostId = hostOfPath(task.projectPath)
  const otherHost = useOtherHost(hostId)
  const away = isAway(otherHost?.connection ?? null)
  // 多机视图采用方案 A：本机任务免标，仅远端任务行尾展示 OS 图标轻胶囊。
  const remoteHostPill = resolveRemoteHostPill({
    showHost,
    hostId,
    remoteHost: otherHost,
    away,
  })
  const originId = flat ? undefined : origin?.summary.id
  const current = useViewStore(
    (s) => !s.settings.open && s.main.kind === 'task' && s.main.taskId === task.id,
  )
  const getInFront = useCallback((): boolean => {
    const view = useViewStore.getState()
    if (view.settings.open) return false
    if (view.main.kind === 'task') return view.main.taskId === task.id
    if (view.main.kind !== 'session') return false
    const id = view.main.sessionId
    return id === originId || useSessionsStore.getState().byId[id]?.task?.taskId === task.id
  }, [task.id, originId])
  const inFront = useSyncExternalStore(subscribeViewAndSessions, getInFront, getInFront)
  const userExpanded = useViewStore((s) => s.expandedParents[task.id])
  const steps = useMemo(() => startedSteps(task), [task])
  const hasSteps = (steps.length > 0 || originId !== undefined) && !flat
  const expanded =
    hasSteps &&
    !selecting &&
    (task.status === 'cancelled' ? userExpanded === true : (userExpanded ?? inFront))
  const setExpanded = (value: boolean) =>
    useViewStore.setState((s) => ({ expandedParents: { ...s.expandedParents, [task.id]: value } }))

  const sessionIds = steps.flatMap((row) => (row.sessionId ? [row.sessionId] : []))
  const sessions = useSessionsStore(useShallow((s) => sessionIds.map((id) => s.byId[id])))
  const missing = steps
    .flatMap((row) => {
      if (row.hostId || !row.sessionId) return []
      const idx = sessionIds.indexOf(row.sessionId)
      return idx >= 0 && sessions[idx] ? [] : [row.sessionId]
    })
    .join(',')
  useTaskSessions(task.id, missing, !away)
  const [cardOpen, setCardOpen] = useState(false)
  const [cardMounted, setCardMounted] = useState(false)
  if (cardOpen && !cardMounted) setCardMounted(true)
  const { view } = useTaskView(task.id, (expanded || cardOpen) && !away)
  // In the status list, a card waits while rows move under a still pointer.
  const previewGate = useStatusPreviewGate()
  useEffect(() => {
    if (previewGate && cardOpen) return previewGate.onQuiet(() => setCardOpen(false))
  }, [previewGate, cardOpen])

  const [moreOpen, setMoreOpen] = useState(false)
  const [moreMounted, setMoreMounted] = useState(false)
  if (moreOpen && !moreMounted) setMoreMounted(true)
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuMounted, setMenuMounted] = useState(false)
  if (menuOpen && !menuMounted) setMenuMounted(true)
  const [pinPopOpen, setPinPopOpen] = useState(false)
  const [badgeOpen, setBadgeOpen] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const variants = useMemo(() => rowVariants(task.id), [task.id])
  const row = useRef<HTMLDivElement>(null)
  const rename = useRenaming(() => row.current?.querySelector<HTMLElement>('[data-sidebar-row]'))
  const reorderGroup = flat ? undefined : sortGroupKey
  const drag = useTaskDragSource(task.id, reorderGroup, rename.renaming)
  const sortState = useSidebarRowSortState(reorderGroup, task.id, drag.draggableId)
  const reduceMotion = useReducedMotionConfig()
  const ownHints = useRenameHints(rename.renaming)
  const base = indent ? INDENT_PAD : ROW_PAD
  const status = withOrigin(
    taskRowStatus(task, sessions, !expanded, view),
    origin && !flat && !expanded ? rowStatus(origin, true) : null,
  )
  useQuotaBack(origin)
  const { prs, sessionByUrl } = useMemo(() => pullRequestsOf(sessions), [sessions])
  const hasBadges = prs.length > 0
  const activeBadgeOpen = hasBadges && badgeOpen
  const folded = hasSteps && !expanded
  const hasDraft = useDraftedSelector(
    (ids) =>
      folded &&
      task.archivedAt == null &&
      ((origin !== undefined && nodeHasDraft(origin, ids)) ||
        allTaskStepSessionIds(task).some((id) => ids.has(id))),
    false,
  )
  const projectPinned = isProjectPinned(task)
  const showProjectPinMark = Boolean(indent) && !context && !flat && projectPinned
  const hasEndContent =
    hasDraft ||
    Boolean(remoteHostPill) ||
    showProjectPinMark ||
    (!away && hasSessionIndicator(status, null))
  const stepCount = steps.length + (originId !== undefined ? 1 : 0)
  const progress = folded && task.status === 'running' ? taskStepPlace(task) : null
  const tabStop = useIsSessionTabStop(task.id, !tabStopDisabled)
  // Archive is the rightmost tool where the menu offers it, never on a computer that is away.
  const archiveTool = task.status !== 'running' && task.archivedAt == null && !away && !selecting
  const canQuickPin = !away && !selecting
  const hasHostLayer = useHasHostLayer()
  const hostLabel = useHostLabel(hostId)
  const supportsSidebarPins = useProjectsStore((s) => hostSupportsSidebarPins(s.noProjects, hostId))
  const hoverPinPlan = canQuickPin
    ? planPinMenu({
        kind: 'task',
        scope: sessionPinScope(task),
        hasHostLayer,
        hostSupportsSidebarPins: supportsSidebarPins,
        canProjectPin: true,
        away,
      })
    : null

  // 无项目文件夹缩进的顶层任务行（paddingLeft 仅 6px，如置顶分组与活动视图）左伸的折角箭头会被侧栏滚动盒裁切，
  // 与 SessionRow 保持一致，改为标题右侧的轻折叠标。
  const inlineStepsToggle = !indent && hasSteps
  const themed = useThemeComponent('sidebar.task')
  const { t: tr } = useTranslation('sidebar')
  const moreRef = useRef<HTMLElement>(null)
  const caret = hasSteps && !inlineStepsToggle && (
    <span
      role="button"
      tabIndex={-1}
      aria-label={expanded ? t('row.collapse') : t('row.expand')}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.stopPropagation()
        setExpanded(!expanded)
      }}
      onDoubleClick={(event) => event.stopPropagation()}
      className="kettu-row-fold-toggle -mr-1.5 -ml-4 grid size-3.5 shrink-0 place-items-center rounded-sm text-(--faint) outline-none hover:text-(--ink)"
    >
      <Glyph icon={expanded ? ArrowDown01Icon : ArrowRight01Icon} size={12} />
    </span>
  )
  // The ring takes the agent's mark's place as the session becomes the task.
  const [fresh] = useState(() => Date.now() - task.createdAt < FRESH_MS)
  const mark = (
    <span className={cn('ui-as-chat-row__logo relative', fresh && 'kettu-ring-in')}>
      <TaskRing task={task} />
    </span>
  )

  const pullsMark = hasBadges && (
    <PullRequestsBadge
      prs={prs}
      sessionIdOf={(pr) => sessionByUrl.get(pr.url) ?? null}
      hostId={hostId}
      onOpen={() => setCardOpen(false)}
      onPopupOpenChange={setBadgeOpen}
    />
  )

  const rowBody = (
    <RowBody>
      {mark}
      <span className="ui-as-side__text" dir="auto">
        {task.title}
      </span>
      <RowHostName hostId={hostId} />
      {pullsMark}
      {inlineStepsToggle ? (
        <span
          role="button"
          tabIndex={-1}
          aria-label={
            progress
              ? `${t('row.stepOf', progress)}, ${expanded ? t('row.collapse') : t('row.expand')}`
              : expanded
                ? t('row.collapse')
                : t('row.expand')
          }
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            // While selecting, a click anywhere on the row picks it.
            if (selecting) return
            event.stopPropagation()
            setExpanded(!expanded)
          }}
          onDoubleClick={(event) => event.stopPropagation()}
          className="kettu-row-fold-toggle inline-flex shrink-0 items-center gap-0.5 rounded px-1 text-[calc(11.5px*var(--ui-scale))] font-normal text-(--faint) tabular-nums outline-none hover:bg-(--hover) hover:text-(--ink)"
        >
          <span>{progress ? t('progress', progress) : stepCount}</span>
          <Glyph icon={expanded ? ArrowDown01Icon : ArrowRight01Icon} size={11} />
        </span>
      ) : (
        progress && (
          <span
            aria-label={t('row.stepOf', progress)}
            className="shrink-0 text-[calc(12px*var(--ui-scale))] font-normal text-(--faint) tabular-nums"
          >
            {t('progress', progress)}
          </span>
        )
      )}
      <RowEnd empty={!hasEndContent}>
        {hasDraft && (
          <span
            data-kettu-slot="row-badge"
            data-session-draft-tag=""
            data-surface={current ? '' : undefined}
            title={t('sidebar:row.draftTooltip')}
            className="kettu-draft-tag"
          >
            {t('sidebar:row.draft')}
          </span>
        )}
        {remoteHostPill && <RemoteHostPill host={remoteHostPill} />}
        {showProjectPinMark && (
          <span
            data-project-pin-mark=""
            role="img"
            aria-label={tr('row.pinnedInProject')}
            title={tr('row.pinnedInProject')}
            className="kettu-project-pin-mark grid size-3.5 shrink-0 place-items-center"
          >
            <Glyph icon={PinIcon} size={11.5} />
          </span>
        )}
        {!away && <SessionIndicator status={status} expiring={null} collapseEmpty />}
      </RowEnd>
    </RowBody>
  )

  // The second line of an activity row.
  const contextLine = context ? (
    <span
      className="kettu-activity-row__context truncate pl-6 text-[calc(11.5px*var(--ui-scale))] leading-4 text-(--faint)"
      title={context}
    >
      {context}
    </span>
  ) : null

  const renameLine = rename.renaming ? (
    <>
      {caret}
      {mark}
      <TaskTitleField
        task={task}
        onDone={rename.finish}
        className="min-w-0 flex-1 bg-transparent outline-none selection:bg-edit-selection aria-invalid:text-danger"
      />
    </>
  ) : null

  const button = (
    <button
      ref={flat ? undefined : drag.ref}
      type="button"
      className={cn(
        'ui-as-side__item ui-as-chat-row__link data-multi-selected:bg-(--row-picked)!',
        context && 'kettu-activity-row__link',
        away && 'text-(--faint)!',
      )}
      data-kettu-slot="sidebar-item"
      data-sidebar-row=""
      data-task-id={task.id}
      data-opens="task"
      data-row-stop={tabStopDisabled ? undefined : task.id}
      tabIndex={tabStop ? 0 : -1}
      role={selecting ? 'treeitem' : undefined}
      aria-selected={pickable ? completedPicked : undefined}
      aria-disabled={selecting && !pickable ? true : undefined}
      data-completed-picked={completedPicked ? '' : undefined}
      data-multi-selected={completedPicked ? '' : undefined}
      aria-current={current ? 'page' : undefined}
      aria-expanded={hasSteps && !selecting ? expanded : undefined}
      onClick={(event) => {
        if (pick(event)) return
        openTask(task.id)
        onOpen?.(task)
      }}
      onDoubleClick={selecting ? undefined : rename.start}
      onKeyDown={(event) => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault()
          setMoreOpen(true)
          return
        }
        if (event.key === 'F2') {
          if (selecting) return
          event.preventDefault()
          rename.start()
          return
        }
        if (!hasSteps || selecting) return
        if (event.key === 'ArrowRight' && !expanded) {
          event.preventDefault()
          setExpanded(true)
        } else if (event.key === 'ArrowLeft' && expanded) {
          event.preventDefault()
          setExpanded(false)
        }
      }}
      style={{ paddingLeft: base }}
    >
      {context ? (
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-2">
            {caret}
            {rowBody}
          </span>
          {contextLine}
        </span>
      ) : (
        <>
          {caret}
          {rowBody}
        </>
      )}
      {completedPicked && <CompletedPickMark />}
    </button>
  )

  const menuItems =
    menuMounted || moreMounted ? (
      <>
        <MenuWhat name={task.title} hostId={hostId} />
        <TaskMenuItems
          task={task}
          onRename={rename.menu.onRename}
          onCancel={() => setCancelling(true)}
          onDelete={() => setDeleting(true)}
        />
      </>
    ) : null

  const drawn = themed && (
    <ThemedControl
      of={themed}
      control={button}
      holds
      roving
      data={{
        id: task.id,
        title: task.title,
        workflow: task.workflowName,
        state: task.status,
        ...statusFields(tr, away ? null : status),
        current,
        away,
        host: remoteHostPill?.name,
        selected: Boolean(completedPicked),
        selecting,
        unread: status.unread,
        draft: hasDraft,
        canArchive: archiveTool,
        steps: stepCount,
        expanded: hasSteps && expanded,
        gutter: Boolean(indent),
        step: progress ?? undefined,
        branch: task.branch ?? undefined,
        context,
        labels: {
          more: tr('row.moreFor', { title: task.title }),
          archive: tr('row.archive'),
          toggle: expanded ? tr('row.collapse') : tr('row.expand'),
          draft: tr('row.draft'),
        },
      }}
      actions={{
        more: selecting
          ? null
          : opens((trigger) => (
              <MenuPress trigger={trigger} open={moreOpen} onPress={setMoreOpen} ref={moreRef} />
            )),
        archive: archiveTool
          ? () => {
              setCardOpen(false)
              archiveTask(task)
            }
          : null,
        toggle: hasSteps && !selecting ? () => setExpanded(!expanded) : null,
      }}
      parts={{
        ring: mark,
        pulls: pullsMark,
        status: !away && <SessionIndicator status={status} expiring={null} collapseEmpty />,
      }}
    />
  )

  const layoutActive =
    Boolean(reorderGroup) &&
    (sortState.groupSorting || sortState.groupSettling) &&
    !sortState.settlingSelf

  return (
    <motion.li
      role={selecting ? 'presentation' : undefined}
      className={cn('flex flex-col', reorderGroup && 'kettu-sort-row')}
      data-sort-row-id={reorderGroup ? task.id : undefined}
      data-sort-section={reorderGroup && projectPinned ? 'project-pinned' : undefined}
      data-sort-past-limit={reorderGroup && pastLimit ? '' : undefined}
      data-sort-active={sortState.groupSorting ? '' : undefined}
      data-sort-slot={sortState.slotHidden ? '' : undefined}
      data-shift={sortState.shift !== 0 ? (sortState.shift < 0 ? 'up' : 'down') : undefined}
      style={
        sortState.shift !== 0
          ? ({ '--kettu-sort-shift': `${sortState.shift}px` } as CSSProperties)
          : undefined
      }
      layout={layoutActive ? 'position' : false}
      transition={
        layoutActive
          ? reduceMotion
            ? SIDEBAR_SORT_LAYOUT_TRANSITION_INSTANT
            : SIDEBAR_SORT_LAYOUT_TRANSITION
          : undefined
      }
      variants={variants}
      initial={isReturning(task.id) ? 'hidden' : false}
      animate="shown"
      exit="exit"
    >
      <div
        ref={row}
        data-kettu-slot="session-row"
        className="ui-as-chat-row"
        data-activity-row={context ? '' : undefined}
        data-has-archive={archiveTool && !drawn ? '' : undefined}
        data-has-pin={hoverPinPlan && !drawn ? '' : undefined}
        data-indent={indent || undefined}
        data-menu={menuOpen || moreOpen || pinPopOpen || undefined}
        data-selecting={selecting ? (pickable ? '' : 'off') : undefined}
        data-has-tools={sidebarRowToolCount({
          renaming: rename.renaming || selecting,
          canArchive: archiveTool,
          canPin: canQuickPin,
        })}
        data-has-badges={hasBadges || inlineStepsToggle ? '' : undefined}
        data-badge-open={activeBadgeOpen ? '' : undefined}
      >
        {rename.renaming ? (
          <>
            <div
              className={cn(
                'ui-as-chat-row__rename flex',
                context ? 'kettu-activity-row__rename' : 'items-center gap-2',
              )}
              style={{ paddingLeft: base }}
            >
              {context ? (
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="flex min-h-[1lh] min-w-0 items-center gap-2">{renameLine}</span>
                  {contextLine}
                </span>
              ) : (
                renameLine
              )}
            </div>
            {ownHints && <RenameHints />}
          </>
        ) : (
          <>
            <ContextMenu
              onOpenChange={setMenuOpen}
              onOpenChangeComplete={(open) => {
                if (!open) setMenuMounted(false)
                rename.menu.onOpenChangeComplete(open)
              }}
            >
              <HoverCard
                key={drawnKey(drawn ?? button)}
                open={cardOpen && !sortState.dragging && !pinPopOpen}
                onOpenChange={(open) =>
                  setCardOpen(
                    open &&
                      !sortState.dragging &&
                      !pinPopOpen &&
                      !badgeInUse(row.current) &&
                      previewGate?.quiet() !== true,
                  )
                }
                onOpenChangeComplete={(open) => {
                  if (!open) setCardMounted(false)
                }}
              >
                <HoverCardTrigger
                  delay={600}
                  closeDelay={0}
                  render={<ContextMenuTrigger render={drawn ?? button} />}
                />
                {cardMounted && (
                  <HoverCardContent
                    side="right"
                    align="start"
                    sideOffset={10}
                    alignOffset={-4}
                    className="pointer-events-none w-[calc(272px*var(--ui-scale))] px-3.5 py-3"
                  >
                    <TaskCard task={task} view={view} />
                  </HoverCardContent>
                )}
              </HoverCard>
              {menuMounted && (
                <ContextMenuContent finalFocus={rename.menu.finalFocus}>
                  {menuItems}
                </ContextMenuContent>
              )}
            </ContextMenu>
            {drawn ? (
              <ThemedRowMenu
                open={moreOpen}
                onOpenChange={setMoreOpen}
                onClosed={() => {
                  setMoreMounted(false)
                  rename.menu.onOpenChangeComplete(false)
                }}
                at={moreRef}
                row={row}
                finalFocus={rename.menu.finalFocus}
              >
                {moreMounted && menuItems}
              </ThemedRowMenu>
            ) : (
              <span className="ui-as-chat-row__tools">
                <DropdownMenu
                  open={moreOpen}
                  onOpenChange={setMoreOpen}
                  onOpenChangeComplete={(open) => {
                    if (!open) setMoreMounted(false)
                    rename.menu.onOpenChangeComplete(open)
                  }}
                >
                  <RowToolTooltip label={t('sidebar:row.more')}>
                    <DropdownMenuTrigger
                      render={
                        <button
                          type="button"
                          tabIndex={-1}
                          aria-label={t('sidebar:row.moreFor', { title: task.title })}
                          className="ui-as-chat-row__tool"
                        />
                      }
                    >
                      <Glyph icon={MoreHorizontalIcon} size={15} />
                    </DropdownMenuTrigger>
                  </RowToolTooltip>
                  {moreMounted && (
                    <DropdownMenuContent align="start" finalFocus={rename.menu.finalFocus}>
                      {menuItems}
                    </DropdownMenuContent>
                  )}
                </DropdownMenu>
                {hoverPinPlan && (
                  <HoverPinButton
                    plan={hoverPinPlan}
                    hostName={hostLabel}
                    onChoose={(nextPlace) => void runPinTask(task, nextPlace, hasHostLayer)}
                    onOpenChange={(nextOpen) => {
                      if (nextOpen) setCardOpen(false)
                      setPinPopOpen(nextOpen)
                    }}
                  />
                )}
                {archiveTool && (
                  <RowToolTooltip label={t('sidebar:row.archive')}>
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label={t('sidebar:row.archive')}
                      onClick={() => {
                        setCardOpen(false)
                        archiveTask(task)
                      }}
                      className="ui-as-chat-row__tool ui-as-chat-row__archive"
                    >
                      <Glyph icon={Archive03Icon} size={14} />
                    </button>
                  </RowToolTooltip>
                )}
              </span>
            )}
          </>
        )}
      </div>
      {footer}
      {hasSteps && (
        <SidebarFold open={expanded}>
          <ul className="flex flex-col">
            <AnimatePresence initial={false}>
              {origin && originId && (
                <OriginRowItem
                  key={originId}
                  node={origin}
                  tabStopDisabled={tabStopDisabled || (indent && isGloballyPinned(origin.summary))}
                  base={base}
                  indent={indent}
                  last={steps.length === 0}
                  away={away}
                />
              )}
              {steps.map((step, i) => (
                <StepRowItem
                  key={step.id}
                  task={task}
                  view={view}
                  row={step}
                  summary={
                    step.sessionId ? sessions[sessionIds.indexOf(step.sessionId)] : undefined
                  }
                  tabStopDisabled={tabStopDisabled}
                  base={base}
                  indent={indent}
                  last={i === steps.length - 1}
                  away={away}
                />
              ))}
            </AnimatePresence>
          </ul>
        </SidebarFold>
      )}
      <CancelTaskDialog task={task} open={cancelling} onOpenChange={setCancelling} />
      {deleting && (
        <PartBoundary>
          <DeleteTasksDialog tasks={[task]} open={deleting} onOpenChange={setDeleting} />
        </PartBoundary>
      )}
    </motion.li>
  )
})

/**
 * Folded "Workflow · Stopped" row nested directly under the conversation a stopped workflow
 * started from: steps start collapsed, expand on click, and the row can be deleted directly.
 */
export const StoppedWorkflowRow = memo(function StoppedWorkflowRow({
  task,
  parentPad,
  indent = false,
  last,
  tabStopDisabled = false,
  selecting = false,
}: {
  task: TaskSummary
  parentPad: number
  indent?: boolean
  last: boolean
  tabStopDisabled?: boolean
  selecting?: boolean
}) {
  const { t } = useTranslation(['tasks', 'sidebar'])
  const hostId = hostOfPath(task.projectPath)
  const away = isAway(useOtherHost(hostId)?.connection ?? null)
  const steps = useMemo(() => startedSteps(task), [task])
  const hasSteps = steps.length > 0
  const currentTask = useViewStore(
    (s) => !s.settings.open && s.main.kind === 'task' && s.main.taskId === task.id,
  )
  const expanded = useViewStore(
    (s) => hasSteps && !selecting && isStoppedWorkflowStepsExpanded(s.expandedParents, task.id),
  )
  const setExpanded = (value: boolean) =>
    useViewStore.setState((s) => ({ expandedParents: { ...s.expandedParents, [task.id]: value } }))

  const sessionIds = steps.flatMap((row) => (row.sessionId ? [row.sessionId] : []))
  const sessions = useSessionsStore(useShallow((s) => sessionIds.map((id) => s.byId[id])))
  const missing = steps
    .flatMap((row) => {
      if (row.hostId || !row.sessionId) return []
      const idx = sessionIds.indexOf(row.sessionId)
      return idx >= 0 && sessions[idx] ? [] : [row.sessionId]
    })
    .join(',')
  useTaskSessions(task.id, missing, expanded && !away)

  const [cardOpen, setCardOpen] = useState(false)
  const [cardMounted, setCardMounted] = useState(false)
  if (cardOpen && !cardMounted) setCardMounted(true)
  const { view } = useTaskView(task.id, (expanded || cardOpen) && !away)

  const [moreOpen, setMoreOpen] = useState(false)
  const [moreMounted, setMoreMounted] = useState(false)
  if (moreOpen && !moreMounted) setMoreMounted(true)
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuMounted, setMenuMounted] = useState(false)
  if (menuOpen && !menuMounted) setMenuMounted(true)
  const [deleting, setDeleting] = useState(false)

  const tabStop = useIsSessionTabStop(task.id, !tabStopDisabled)
  const variants = useMemo(() => rowVariants(task.id), [task.id])
  const pad = parentPad + NESTED_STEP
  const canDelete = !away && !selecting

  const menuItems =
    menuMounted || moreMounted ? (
      <>
        <MenuWhat name={task.title} hostId={hostId} />
        <DropdownMenuItem data-opens="task" onClick={() => openTask(task.id)}>
          <MenuGlyph icon={LinkSquare02Icon} />
          {t('sidebar:row.open')}
        </DropdownMenuItem>
        {!away && task.archivedAt == null && (
          <DropdownMenuItem onClick={() => archiveTask(task)}>
            <MenuGlyph icon={Archive03Icon} />
            {t('sidebar:row.archive')}
          </DropdownMenuItem>
        )}
        {!away && (
          <DropdownMenuItem variant="destructive" onClick={() => setDeleting(true)}>
            <Glyph icon={Delete02Icon} size={15} />
            {t('sidebar:row.deleteMenu')}
          </DropdownMenuItem>
        )}
      </>
    ) : null

  const rowButton = (
    <button
      type="button"
      className={cn('ui-as-side__item ui-as-chat-row__link select-none', away && 'text-(--faint)!')}
      data-kettu-slot="sidebar-item"
      data-sidebar-row=""
      data-stopped-workflow-row=""
      data-opens={hasSteps ? undefined : 'task'}
      data-task-id={task.id}
      data-row-stop={tabStopDisabled ? undefined : task.id}
      tabIndex={tabStop ? 0 : -1}
      aria-current={currentTask ? 'page' : undefined}
      aria-expanded={hasSteps && !selecting ? expanded : undefined}
      onClick={() => {
        if (hasSteps) setExpanded(!expanded)
        else openTask(task.id)
      }}
      onKeyDown={(event) => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault()
          setMoreOpen(true)
          return
        }
        if (!hasSteps || selecting) return
        if (event.key === 'ArrowRight' && !expanded) {
          event.preventDefault()
          setExpanded(true)
        } else if (event.key === 'ArrowLeft' && expanded) {
          event.preventDefault()
          setExpanded(false)
        }
      }}
      style={{ paddingLeft: pad }}
    >
      <RowBody>
        <span className="ui-as-chat-row__logo relative text-(--faint)">
          <TaskRing task={task} size={14} />
        </span>
        <span className="ui-as-side__text text-(--muted)">{t('row.stoppedWorkflow')}</span>
        <RowEnd empty={false}>
          {hasSteps && (
            <span
              aria-label={expanded ? t('row.collapse') : t('row.expand')}
              className="kettu-row-fold-toggle inline-flex shrink-0 items-center gap-0.5 rounded px-1 text-[calc(11.5px*var(--ui-scale))] font-normal text-(--faint) tabular-nums"
            >
              <span>{steps.length}</span>
              <Glyph icon={expanded ? ArrowDown01Icon : ArrowRight01Icon} size={11} />
            </span>
          )}
          <span className="text-[calc(12px*var(--ui-scale))] font-normal whitespace-nowrap text-(--faint)">
            {t('ended.cancelled')}
          </span>
        </RowEnd>
      </RowBody>
    </button>
  )

  return (
    <motion.li
      className="relative flex flex-col"
      variants={variants}
      initial={false}
      animate="shown"
      exit="exit"
    >
      <div
        data-kettu-slot="session-row"
        className="ui-as-chat-row"
        data-indent={indent || undefined}
        data-menu={menuOpen || moreOpen || undefined}
        data-has-tools={selecting ? undefined : canDelete ? '2' : '1'}
      >
        <ContextMenu
          open={menuOpen}
          onOpenChange={(open) => {
            if (open) setCardOpen(false)
            setMenuOpen(open)
          }}
          onOpenChangeComplete={(open) => {
            if (!open) setMenuMounted(false)
          }}
        >
          <HoverCard
            open={cardOpen}
            onOpenChange={(open) => setCardOpen(open && !menuOpen && !moreOpen)}
            onOpenChangeComplete={(open) => {
              if (!open) setCardMounted(false)
            }}
          >
            <HoverCardTrigger
              delay={600}
              closeDelay={0}
              render={<ContextMenuTrigger render={rowButton} />}
            />
            {cardMounted && (
              <HoverCardContent
                side="right"
                align="start"
                sideOffset={10}
                alignOffset={-4}
                className="pointer-events-none w-[calc(272px*var(--ui-scale))] px-3.5 py-3"
              >
                <TaskCard task={task} view={view} />
              </HoverCardContent>
            )}
          </HoverCard>
          {menuMounted && <ContextMenuContent>{menuItems}</ContextMenuContent>}
        </ContextMenu>
        {!selecting && (
          <span className="ui-as-chat-row__tools">
            <DropdownMenu
              open={moreOpen}
              onOpenChange={(open) => {
                if (open) setCardOpen(false)
                setMoreOpen(open)
              }}
              onOpenChangeComplete={(open) => {
                if (!open) setMoreMounted(false)
              }}
            >
              <RowToolTooltip label={t('sidebar:row.more')}>
                <DropdownMenuTrigger
                  render={
                    <button
                      type="button"
                      tabIndex={-1}
                      aria-label={t('sidebar:row.moreFor', { title: task.title })}
                      className="ui-as-chat-row__tool"
                    />
                  }
                >
                  <Glyph icon={MoreHorizontalIcon} size={15} />
                </DropdownMenuTrigger>
              </RowToolTooltip>
              {moreMounted && <DropdownMenuContent align="start">{menuItems}</DropdownMenuContent>}
            </DropdownMenu>
            {canDelete && (
              <RowToolTooltip label={t('sidebar:row.delete')}>
                <button
                  type="button"
                  tabIndex={-1}
                  aria-label={t('sidebar:row.delete')}
                  onClick={() => {
                    setCardOpen(false)
                    setDeleting(true)
                  }}
                  className="ui-as-chat-row__tool"
                >
                  <Glyph icon={Delete02Icon} size={14} />
                </button>
              </RowToolTooltip>
            )}
          </span>
        )}
      </div>
      {hasSteps && (
        <SidebarFold open={expanded}>
          <ul className="flex flex-col">
            <AnimatePresence initial={false}>
              {steps.map((step, i) => (
                <StepRowItem
                  key={step.id}
                  task={task}
                  view={view}
                  row={step}
                  summary={
                    step.sessionId ? sessions[sessionIds.indexOf(step.sessionId)] : undefined
                  }
                  tabStopDisabled={tabStopDisabled}
                  base={pad}
                  indent={indent}
                  last={i === steps.length - 1}
                  away={away}
                />
              ))}
            </AnimatePresence>
          </ul>
        </SidebarFold>
      )}
      <TreeLine last={last} left={parentPad + TREE_LINE_OFFSET} />
      <PartBoundary>
        <DeleteTasksDialog
          tasks={[task]}
          open={deleting}
          onOpenChange={setDeleting}
          onDeleted={() => {
            const view = useViewStore.getState()
            const viewingOwnStep =
              !view.settings.open &&
              view.main.kind === 'session' &&
              (useSessionsStore.getState().byId[view.main.sessionId]?.task?.taskId === task.id ||
                allTaskStepSessionIds(task).includes(view.main.sessionId))
            if (currentTask || viewingOwnStep) navigateToWorkflowOrigin(task)
          }}
        />
      </PartBoundary>
    </motion.li>
  )
})

/** A folded task's status with its conversation's, the loudest of each. */
function withOrigin(own: RowStatus, origin: RowStatus | null): RowStatus {
  if (!origin) return own
  return {
    waiting: own.waiting + origin.waiting,
    failed: own.failed || origin.failed,
    running: own.running || origin.running,
    interrupted: own.interrupted || origin.interrupted,
    background: joinBackground([own.background, origin.background]),
    starting: own.starting || origin.starting,
    unread: own.unread || origin.unread,
  }
}

/**
 * The conversation a task started from, under the task as Started here: a speech mark, the
 * session's own status, hover card, and row management menu; it opens the conversation beside it.
 */
const OriginRowItem = memo(function OriginRowItem({
  node,
  tabStopDisabled = false,
  base,
  indent,
  last,
  away,
}: {
  node: SessionNode
  tabStopDisabled?: boolean
  base: number
  indent: boolean
  last: boolean
  away: boolean
}) {
  const { t } = useTranslation(['tasks', 'sidebar'])
  const { summary, children } = node
  const current = useViewStore(
    (s) => !s.settings.open && s.main.kind === 'session' && s.main.sessionId === summary.id,
  )
  const tabStop = useIsSessionTabStop(summary.id, !tabStopDisabled)
  const variants = useMemo(() => rowVariants(summary.id), [summary.id])
  const cache = useSessionCache(summary)
  const gone = useGoneLabel(cache)
  const expiring = cache?.state === 'ending' ? cache.cache : null
  const status = rowStatus(node, false)
  const hasDraft = useHasSessionDraft(summary.id)
  const hasEndContent = hasDraft || (!away && hasSessionIndicator(status, expiring))
  const open = () => openSession(summary.id, summary.projectPath)

  return (
    <motion.li
      className="relative flex flex-col"
      variants={variants}
      initial={false}
      animate="shown"
      exit="exit"
    >
      <NestedSessionRow
        summary={summary}
        sessionId={summary.id}
        cache={cache}
        status={status}
        label={sessionTitle(summary)}
        subagents={away ? undefined : node.subagents}
        onOpen={open}
        indent={indent}
        canPrefetch={!away && !current}
        renderButton={({ onOpenMenu, onBeforeClick, prefetch }) => (
          <button
            type="button"
            className={cn('ui-as-side__item ui-as-chat-row__link', away && 'text-(--faint)!')}
            data-sidebar-row=""
            data-session-id={summary.id}
            data-row-stop={tabStopDisabled ? undefined : summary.id}
            tabIndex={tabStop ? 0 : -1}
            aria-current={current ? 'page' : undefined}
            onPointerEnter={prefetch.onPointerEnter}
            onPointerLeave={prefetch.onPointerLeave}
            onPointerDown={prefetch.onPointerDown}
            onClick={() => {
              onBeforeClick()
              open()
            }}
            onKeyDown={(event) => {
              if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                event.preventDefault()
                onOpenMenu()
              }
            }}
            style={{ paddingLeft: base + NESTED_STEP }}
          >
            <RowBody>
              <span
                className={cn(
                  'ui-as-chat-row__logo relative text-(--faint) transition-[filter,opacity] duration-(--duration-base)',
                  cacheGone(cache) && 'opacity-40 grayscale',
                )}
              >
                <Glyph icon={BubbleChatIcon} size={14} />
              </span>
              <span className="ui-as-side__text text-(--muted)">{t('row.startedHere')}</span>
              {gone && <span className="sr-only">{gone}</span>}
              <SessionClock sessionId={summary.id} />
              <RowEnd empty={!hasEndContent}>
                {hasDraft && (
                  <span
                    data-session-draft-tag=""
                    data-surface={current ? '' : undefined}
                    title={t('sidebar:row.draftTooltip')}
                    className="kettu-draft-tag"
                  >
                    {t('sidebar:row.draft')}
                  </span>
                )}
                {!away && <SessionIndicator status={status} expiring={expiring} collapseEmpty />}
              </RowEnd>
            </RowBody>
          </button>
        )}
      />
      {/* 修复 #4157：递归展示从 Started here 原对话派生出的嵌套子会话，避免侧栏不可见。 */}
      {children.length > 0 && (
        <ul className="flex flex-col">
          <AnimatePresence initial={false}>
            {children.map((child, i) => (
              <SessionRow
                key={child.summary.id}
                node={child}
                tabStopDisabled={tabStopDisabled}
                onOpen={openNestedSession}
                indent={indent}
                depth={2}
                branch={i === children.length - 1 ? 'last' : 'middle'}
              />
            ))}
          </AnimatePresence>
        </ul>
      )}
      <TreeLine last={last} left={base + TREE_LINE_OFFSET} />
    </motion.li>
  )
})

/** A task's pull requests: those its steps' sessions opened or found on its branch, once each. */
function pullRequestsOf(sessions: readonly (SessionSummary | undefined)[]): {
  prs: SessionPullRequest[]
  sessionByUrl: Map<string, string>
} {
  const byUrl = new Map<string, SessionPullRequest>()
  const sessionByUrl = new Map<string, string>()
  for (const summary of sessions) {
    if (!summary) continue
    for (const pr of sessionPullRequests(summary)) {
      if (!byUrl.has(pr.url)) {
        byUrl.set(pr.url, pr)
        sessionByUrl.set(pr.url, summary.id)
      }
    }
  }
  return { prs: [...byUrl.values()], sessionByUrl }
}

/**
 * A started step under its task, as a sub-session under its parent: its agent's mark, its name,
 * its own session's status, hover card, and row management menu. It opens its session; a person's
 * step, which has none, opens the task.
 */
const StepRowItem = memo(function StepRowItem({
  task,
  view,
  row,
  summary,
  tabStopDisabled = false,
  base,
  indent,
  last,
  away,
}: {
  task: TaskSummary
  view: TaskView | undefined
  row: StepRow
  summary: SessionSummary | undefined
  tabStopDisabled?: boolean
  base: number
  indent: boolean
  last: boolean
  away: boolean
}) {
  const { t } = useTranslation(['tasks', 'sidebar'])
  const { step } = row
  const hostId = row.hostId ?? step.hostId ?? hostOfPath(task.projectPath)
  const hostName = row.hostName ?? (row.isLatestRound ? step.hostName : undefined)
  const rowProjectPath = row.projectPath ?? step.projectPath
  const sessionId = summary?.id ?? row.sessionId ?? null
  const current = useViewStore(
    (s) =>
      !s.settings.open &&
      s.main.kind === 'session' &&
      Boolean(sessionId) &&
      s.main.sessionId === sessionId,
  )
  const tabStop = useIsSessionTabStop(row.id, !tabStopDisabled)
  const variants = useMemo(() => rowVariants(row.id), [row.id])
  const cache = useSessionCache(summary)
  const gone = useGoneLabel(cache)
  const expiring = cache?.state === 'ending' ? cache.cache : null
  const latestStepRound = row.isLatestRound ? latestRound(view, step.id) : undefined
  const status = stepRowStatus(
    row.isLatestRound ? step : { ...step, state: 'done' },
    summary,
    latestStepRound,
  )
  const titleParts = useStepTitleParts({
    density: 'tree',
    summary,
    step,
    round: latestStepRound,
    task,
    view,
    roundNumber: row.roundNumber,
  })
  const name = titleParts.skipped
    ? `${titleParts.full}${t('separator')}${t('state.skipped')}`
    : titleParts.full
  const hasDraft = useDraftedSelector((ids) => Boolean(sessionId && ids.has(sessionId)), false)
  const hasEndContent =
    hasDraft || Boolean(hostName) || (!away && hasSessionIndicator(status, expiring))
  const open = () =>
    summary
      ? openSession(summary.id, summary.projectPath)
      : row.sessionId && (row.hostId ?? step.hostId)
        ? openStepSession(
            row.sessionId,
            task.projectPath,
            (row.hostId ?? step.hostId)!,
            rowProjectPath,
          )
        : openTask(task.id)

  return (
    <motion.li
      className="relative flex flex-col"
      variants={variants}
      initial={false}
      animate="shown"
      exit="exit"
    >
      <NestedSessionRow
        summary={summary}
        sessionId={sessionId}
        cache={cache}
        status={status}
        label={name}
        onOpen={open}
        indent={indent}
        canPrefetch={!away && !current}
        renderButton={({ onOpenMenu, onBeforeClick, prefetch }) => (
          <button
            type="button"
            className={cn('ui-as-side__item ui-as-chat-row__link', away && 'text-(--faint)!')}
            data-sidebar-row=""
            data-session-id={sessionId ?? undefined}
            data-opens={sessionId ? undefined : 'task'}
            data-row-stop={tabStopDisabled ? undefined : row.id}
            tabIndex={tabStop ? 0 : -1}
            aria-current={current ? 'page' : undefined}
            aria-label={t('row.step', { step: name, task: task.title })}
            aria-description={gone ?? undefined}
            onPointerEnter={prefetch.onPointerEnter}
            onPointerLeave={prefetch.onPointerLeave}
            onPointerDown={prefetch.onPointerDown}
            onClick={() => {
              onBeforeClick()
              open()
            }}
            onKeyDown={(event) => {
              if (!sessionId) return
              if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
                event.preventDefault()
                onOpenMenu()
              }
            }}
            style={{ paddingLeft: base + NESTED_STEP }}
          >
            <RowBody>
              <span className="ui-as-chat-row__logo relative">
                {(() => {
                  // 优先读取实时会话的 agentId，确保步骤切换 Agent 接手后侧栏图标即时同步。
                  const agentId = summary?.agentId ?? row.agentId ?? step.agentId
                  return agentId ? (
                    <AgentMark
                      agent={agentId}
                      size={14}
                      hostId={hostId}
                      className={cn(
                        'transition-[filter,opacity] duration-(--duration-base)',
                        (cacheGone(cache) || titleParts.skipped) && 'opacity-40 grayscale',
                      )}
                    />
                  ) : (
                    <Glyph icon={UserIcon} size={14} />
                  )
                })()}
              </span>
              <span className="ui-as-side__text min-w-0 flex-1 overflow-hidden">
                <StepTitleDisplay
                  parts={titleParts}
                  badgeClassName={current ? 'bg-surface text-primary' : undefined}
                />
              </span>
              {gone && <span className="sr-only">{gone}</span>}
              {sessionId && <SessionClock sessionId={sessionId} />}
              <RowEnd empty={!hasEndContent}>
                {hasDraft && (
                  <span
                    data-session-draft-tag=""
                    data-surface={current ? '' : undefined}
                    title={t('sidebar:row.draftTooltip')}
                    className="kettu-draft-tag"
                  >
                    {t('sidebar:row.draft')}
                  </span>
                )}
                {hostName && (
                  <span className="max-w-20 shrink-0 truncate text-[calc(11px*var(--ui-scale))] font-normal text-(--faint)">
                    {hostName}
                  </span>
                )}
                {!away && <SessionIndicator status={status} expiring={expiring} collapseEmpty />}
              </RowEnd>
            </RowBody>
          </button>
        )}
      />
      <TreeLine last={last} left={base + TREE_LINE_OFFSET} />
    </motion.li>
  )
})

/**
 * Shared row chrome for a workflow task's nested rows (origin session and step sessions): adds the
 * context menu, hover More menu, hover session card (when loaded), and delete dialog so workflow
 * child sessions expose the same row management actions as delegated sub-sessions.
 */
function NestedSessionRow({
  summary,
  sessionId,
  cache,
  status,
  label,
  subagents,
  onOpen,
  indent,
  canPrefetch = true,
  renderButton,
}: {
  summary: SessionSummary | undefined
  sessionId: string | null
  cache: SessionCache
  status: RowStatus
  label: string
  subagents?: readonly SessionSummary[]
  onOpen: () => void
  indent: boolean
  canPrefetch?: boolean
  renderButton: (controls: {
    onOpenMenu: () => void
    onBeforeClick: () => void
    prefetch: ReturnType<typeof useSessionPrefetch>
  }) => ReactElement
}) {
  const { t } = useTranslation('sidebar')
  const reminded = usePendingReminder(sessionId ?? '') !== null
  const sessionPrefetch = useSessionPrefetch(sessionId, canPrefetch)
  const [moreOpen, setMoreOpen] = useState(false)
  const [moreMounted, setMoreMounted] = useState(false)
  if (moreOpen && !moreMounted) setMoreMounted(true)
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuMounted, setMenuMounted] = useState(false)
  if (menuOpen && !menuMounted) setMenuMounted(true)
  const [cardOpen, setCardOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)

  useEffect(() => {
    if (!menuOpen && !moreOpen) return
    return useViewStore.subscribe((state, previous) => {
      if ((!state.sidebarDrawer && previous.sidebarDrawer) || state.main !== previous.main) {
        setMenuOpen(false)
        setMoreOpen(false)
        setCardOpen(false)
      }
    })
  }, [menuOpen, moreOpen])

  const button = renderButton({
    onOpenMenu: () => setMoreOpen(true),
    onBeforeClick: () => {
      sessionPrefetch.cancel()
      setMenuOpen(false)
      setMoreOpen(false)
      setCardOpen(false)
    },
    prefetch: sessionPrefetch,
  })

  if (!sessionId) {
    return (
      <div className="ui-as-chat-row" data-indent={indent || undefined}>
        {button}
      </div>
    )
  }

  const menuItems =
    menuMounted || moreMounted ? (
      summary ? (
        <PartBoundary>
          <SessionMenuItems
            summary={summary}
            what
            onNewSubSession={NOOP}
            onDelete={() => setDeleting(true)}
            onClose={() => {
              setMenuOpen(false)
              setMoreOpen(false)
            }}
            subagents={subagents}
          />
        </PartBoundary>
      ) : (
        <RemoteStepMenuItems sessionId={sessionId} onOpen={onOpen} />
      )
    ) : null

  const onMenuKeyDown = summary
    ? (event: Parameters<typeof runSessionMenuAccelerator>[0]) =>
        runSessionMenuAccelerator(event, isMac)
    : undefined

  return (
    <>
      <div
        className="ui-as-chat-row"
        data-indent={indent || undefined}
        data-menu={menuOpen || moreOpen || undefined}
        data-has-tools="1"
        data-has-badges={reminded ? '' : undefined}
      >
        <ContextMenu
          open={menuOpen}
          onOpenChange={(open) => {
            if (open) setCardOpen(false)
            setMenuOpen(open)
          }}
          onOpenChangeComplete={(open) => {
            if (!open) setMenuMounted(false)
          }}
        >
          {summary ? (
            <StepHover
              summary={summary}
              cache={cache}
              status={status}
              open={cardOpen}
              onOpenChange={setCardOpen}
              trigger={<ContextMenuTrigger render={button} />}
            />
          ) : (
            <ContextMenuTrigger render={button} />
          )}
          {menuMounted && (
            <ContextMenuContent onKeyDown={onMenuKeyDown}>{menuItems}</ContextMenuContent>
          )}
        </ContextMenu>
        <span className="ui-as-chat-row__tools">
          <DropdownMenu
            open={moreOpen}
            onOpenChange={(open) => {
              if (open) setCardOpen(false)
              setMoreOpen(open)
            }}
            onOpenChangeComplete={(open) => {
              if (!open) setMoreMounted(false)
            }}
          >
            <RowToolTooltip label={t('row.more')}>
              <DropdownMenuTrigger
                render={
                  <button
                    type="button"
                    tabIndex={-1}
                    aria-label={t('row.moreFor', { title: label })}
                    className="ui-as-chat-row__tool"
                  />
                }
              >
                <Glyph icon={MoreHorizontalIcon} size={15} />
              </DropdownMenuTrigger>
            </RowToolTooltip>
            {moreMounted && (
              <DropdownMenuContent align="start" onKeyDown={onMenuKeyDown}>
                {menuItems}
              </DropdownMenuContent>
            )}
          </DropdownMenu>
        </span>
      </div>
      {summary && deleting && (
        <PartBoundary>
          <DeleteSessionDialog
            sessionId={summary.id}
            title={sessionTitle(summary)}
            open={deleting}
            onOpenChange={setDeleting}
          />
        </PartBoundary>
      )}
    </>
  )
}

/** Fallback menu for a step session whose summary has not yet loaded locally (e.g. remote host). */
function RemoteStepMenuItems({ sessionId, onOpen }: { sessionId: string; onOpen: () => void }) {
  const { t } = useTranslation('sidebar')
  return (
    <>
      <DropdownMenuItem onClick={onOpen}>
        <MenuGlyph icon={LinkSquare02Icon} />
        {t('row.open')}
      </DropdownMenuItem>
      <DropdownMenuItem onClick={() => copySessionId(sessionId)}>
        <MenuGlyph icon={Copy01Icon} />
        {t('row.copySessionId')}
      </DropdownMenuItem>
    </>
  )
}

/** A step's row with its session's hover card, as a session row has. */
function StepHover({
  summary,
  cache,
  status,
  open,
  onOpenChange,
  trigger,
}: {
  summary: SessionSummary
  cache: SessionCache
  status: RowStatus
  open: boolean
  onOpenChange: (next: boolean) => void
  trigger: ReactElement
}) {
  const [mounted, setMounted] = useState(false)
  if (open && !mounted) setMounted(true)
  const outputsPrefetch = useHoverOutputsPrefetch(summary)
  return (
    <HoverCard
      open={open}
      onOpenChange={(next) => {
        if (next) outputsPrefetch.cancel()
        onOpenChange(next)
      }}
      onOpenChangeComplete={(next) => {
        if (!next) setMounted(false)
      }}
    >
      <HoverCardTrigger
        delay={600}
        closeDelay={150}
        onPointerEnter={outputsPrefetch.onPointerEnter}
        onPointerLeave={outputsPrefetch.onPointerLeave}
        render={trigger}
      />
      {mounted && (
        <HoverCardContent
          side="right"
          align="start"
          sideOffset={10}
          alignOffset={-4}
          className="w-[calc(340px*var(--ui-scale))] p-0"
        >
          <SessionCard
            summary={summary}
            cache={cache}
            status={status}
            onOpen={() => onOpenChange(false)}
          />
        </HoverCardContent>
      )}
    </HoverCard>
  )
}
