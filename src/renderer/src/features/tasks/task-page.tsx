import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from 'react'
import {
  Alert02Icon,
  ArrowRight01Icon,
  ArrowUp02Icon,
  Attachment01Icon,
  BookmarkAdd01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  File01Icon,
  FlowIcon,
  GitBranchIcon,
  GitMergeIcon,
  Image01Icon,
  MinusSignCircleIcon,
  MoreHorizontalIcon,
  RefreshIcon,
  SidebarRightIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useDefaultLayout } from 'react-resizable-panels'
import { useShallow } from 'zustand/react/shallow'
import { githubReferenceOf, type GitHubReference } from '@shared/git'
import {
  canSubmitTaskStepDraft,
  EMPTY_TASK_STEP_DRAFT,
  getTaskStepDraft,
  getTaskStepDraftVersion,
  resolveDefaultTaskStepId,
  resolveFocusNeedDocumentId,
  resolveTaskComposerStepId,
  resolveTaskStepSendMode,
  resolveTaskWorkbenchLayout,
  TASK_INSPECTOR_DEFAULT_SIZE,
  TASK_INSPECTOR_MIN_WIDTH,
  TASK_INSPECTOR_PANEL_ID,
  TASK_MAIN_PANEL_ID,
  taskStepDraftKey,
} from '@shared/task-workbench'
import {
  MAX_STEP_INPUT_ATTACHMENTS,
  normalizeHeldByUser,
  stepPrefixOf,
  type TaskSummary,
  type TaskView,
  type WireWorkflowEntry,
} from '@shared/workflow'
import { serializeWorkflowToYamlV2 } from '@shared/workflow-ast'
import { Icon } from '@renderer/components/affect/app-shell'
import { ChatComposer } from '@renderer/components/affect/chat-composer'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
import { ThemeRegionBackground } from '@renderer/components/theme-region-background'
import { useThemeComponent } from '@renderer/features/theme-components/hooks'
import { Button } from '@renderer/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@renderer/components/ui/dropdown-menu'
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@renderer/components/ui/empty'
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@renderer/components/ui/resizable'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { useReferenceData } from '@renderer/features/git/gh-reference-data'
import { TrayStyles } from '@renderer/features/session/composer/affect-styles'
import { SendFace } from '@renderer/features/session/composer/send-face'
import { ThemedTools } from '@renderer/features/session/composer/themed-tools'
import { ThreadSkeleton } from '@renderer/features/session/session-states'
import { Glyph } from '@renderer/features/shell/glyph'
import { useNarrowWindow } from '@renderer/features/shell/narrow'
import { RowEndContext } from '@renderer/features/shell/corner'
import { SHEET, SHEET_PANEL } from '@renderer/features/shell/sheet'
import { TITLE_FIELD, TITLE_NAME } from '@renderer/features/shell/title-name'
import { BarGroup, BarRoom, TopBar } from '@renderer/features/shell/top-bar'
import { BAR_TITLE } from '@renderer/features/shell/top-bar-layout'
import { useRenaming } from '@renderer/features/sidebar/use-renaming'
import { errorMessage, host, hostAt, sessionHost, taskHost } from '@renderer/lib/host'
import { prepareWorkflowForHostSave } from '@renderer/lib/workflow-host-save'
import { sendErrorMessage, sendOnce } from '@renderer/lib/send-once'
import { hostOfPath } from '@renderer/lib/host-paths'
import { layoutStorage } from '@renderer/lib/storage'
import { cn } from '@renderer/lib/utils'
import { useArtifactsStore } from '@renderer/stores/artifacts'
import { loadReference } from '@renderer/stores/git'
import { isAway, useOtherHost } from '@renderer/stores/hosts'
import { useSessionsStore } from '@renderer/stores/sessions'
import { retryTaskLists, useTaskAbsence } from '@renderer/stores/task-absence'
import { useTasksStore } from '@renderer/stores/tasks'
import {
  openArtifact,
  openArtifactTab,
  openNewSession,
  setTaskFlow,
  taskPanel,
} from '@renderer/stores/view'
import { useWorkflowsStore, workflowsKey } from '@renderer/stores/workflows'
import { DeliverableRows } from './deliverables'
import { KeptWorktreesCard } from './kept-worktrees'
import { Flowchart } from './flowchart'
import { latestRound, needKey, progressText, workflowTitle } from './model'
import {
  ensureStepAttachmentsUploaded,
  readStepAttachments,
  removeStepAttachment,
  type StepAttachmentDraft,
} from './step-attachments'
import { DeleteTasksDialog } from './delete-task-dialog'
import { CancelTaskDialog, TaskMenuItems, TaskTitleField } from './task-menu'
import { updateTask } from './actions'
import { TaskInspector, type TaskInspectorTab } from './task-inspector'
import { TaskRing } from './task-ring'
import { StartedFrom, Timeline } from './timeline'
import { useTaskSessions, useTaskView } from './use-task'

const PANEL_OPEN_KEY = 'kettu:task-inspector-open'

function readInspectorOpen(): boolean {
  try {
    const raw = layoutStorage.getItem(PANEL_OPEN_KEY)
    if (raw === '0' || raw === 'false') return false
    return true
  } catch {
    return true
  }
}

function writeInspectorOpen(open: boolean): void {
  try {
    layoutStorage.setItem(PANEL_OPEN_KEY, open ? '1' : '0')
  } catch {
    // Ignore storage quota or sandbox restrictions.
  }
}

/**
 * Plan A native dual-sheet Task workbench:
 * - Left independent SHEET: top bar (TaskRing, title, workflow chip, Flowchart | Timeline
 *   switch, inspector toggle), top-down vertical flowchart or timeline, and bottom NotesComposer.
 * - Right independent SHEET: TaskInspector with Step / Needs / Deliverables / Host & Pin.
 */
export default function TaskPage({
  taskId,
  flow,
  opened = null,
}: {
  taskId: string
  flow: boolean
  /** The view it is shown by: each one that names a step brings the page to that step. */
  opened?: { stepId?: string } | null
}) {
  const { t, i18n } = useTranslation('tasks')
  const task = useTasksStore((s) => s.summaries[taskId])
  const away = isAway(useOtherHost(task ? hostOfPath(task.projectPath) : null)?.connection ?? null)
  const { view, error, retry } = useTaskView(taskId, !!task && !away)
  const sessionIds = (task?.steps ?? []).flatMap((step) =>
    !step.hostId && step.sessionId ? [step.sessionId] : [],
  )
  const missing = useSessionsStore(useShallow((s) => sessionIds.filter((id) => !s.byId[id]))).join(
    ',',
  )
  useTaskSessions(taskId, missing, !!task && !away)

  const narrow = useNarrowWindow()
  const end = useContext(RowEndContext)
  const [inspectorPref, setInspectorPref] = useState<boolean | null>(null)
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null)
  const [userTab, setUserTab] = useState<TaskInspectorTab | null>(null)
  const [focusNeed, setFocusNeed] = useState<{ key: string; nonce: number } | null>(null)
  const [restartingStep, setRestartingStep] = useState(false)

  // Opened for a step: what waits for the user there is at the top of the step's details.
  const [openedBefore, setOpenedBefore] = useState<typeof opened>(null)
  if (view && opened?.stepId && opened !== openedBefore) {
    const need = view.needs.find((one) => one.stepId === opened.stepId)
    setOpenedBefore(opened)
    setSelectedStepId(opened.stepId)
    setInspectorPref(true)
    setUserTab('step')
    if (need) setFocusNeed({ key: needKey(need), nonce: (focusNeed?.nonce ?? 0) + 1 })
  }

  const hasNeeds = view
    ? view.status === 'running' && view.needs.length > 0
    : task?.status === 'running' && task.needsYou
  const inspectorOpen = inspectorPref ?? (narrow ? false : hasNeeds ? true : readInspectorOpen())
  const inspectorTab: TaskInspectorTab = userTab ?? 'step'
  const workbenchLayout = resolveTaskWorkbenchLayout({
    hasView: !!view,
    inspectorOpen,
    narrow,
    reserveInspector: !view && !error && !away,
  })

  const { defaultLayout, onLayoutChanged } = useDefaultLayout({
    id: 'kettu-task-workbench',
    panelIds: workbenchLayout.panelIds,
    storage: layoutStorage,
    onlySaveAfterUserInteractions: true,
  })

  const effectiveStepId = useMemo(() => {
    if (!view) return ''
    if (selectedStepId && view.workflow.steps.some((s) => s.id === selectedStepId)) {
      return selectedStepId
    }
    const source = task && task.updatedAt > view.updatedAt ? task : view
    return resolveDefaultTaskStepId(source) ?? view.workflow.steps[0]?.id ?? ''
  }, [task, view, selectedStepId])

  const toggleInspector = () => {
    const next = !inspectorOpen
    setInspectorPref(next)
    writeInspectorOpen(next)
  }

  const handleSelectStep = (stepId: string) => {
    setSelectedStepId(stepId)
    if (!inspectorOpen) {
      setInspectorPref(true)
      writeInspectorOpen(true)
    }
    if (inspectorTab !== 'pin') {
      setUserTab('step')
    }
  }

  const handleFocusNeed = () => {
    if (!view || view.needs.length === 0) return
    const firstNeed = view.needs[0]!
    setFocusNeed((prev) => ({ key: needKey(firstNeed), nonce: (prev?.nonce ?? 0) + 1 }))
    if (firstNeed.kind === 'circuit_breaker') {
      if (!inspectorOpen) {
        setInspectorPref(true)
        writeInspectorOpen(true)
      }
      setUserTab('needs')
      return
    }
    setSelectedStepId(firstNeed.stepId)
    if (!inspectorOpen) {
      setInspectorPref(true)
      writeInspectorOpen(true)
    }
    setUserTab('step')
    const docId = resolveFocusNeedDocumentId(view, firstNeed, useArtifactsStore.getState().hidden)
    if (docId) {
      const hasSidePanel = Boolean(task && (task.worktreePath ?? task.projectPath))
      if (hasSidePanel) {
        openArtifactTab(taskPanel(view.id), docId, { preview: true })
      } else {
        openArtifact(docId)
      }
    }
  }

  // The timeline opens at its end, as a thread does, where what waits for you is.
  const scroller = useRef<HTMLDivElement>(null)
  const ready = !!view
  useLayoutEffect(() => {
    const element = scroller.current
    if (ready && element) element.scrollTop = element.scrollHeight
  }, [ready, flow])

  // Shown, it counts as read, but for the user's own mark, which opening it took back already.
  const unread = task?.unread === true && !task.manualUnread
  useEffect(() => {
    if (unread) void updateTask(taskId, { unread: false }).catch(() => {})
  }, [unread, taskId])

  if (!task) {
    return (
      <div data-kettu-region="task" className={cn(SHEET, 'flex h-full min-h-0 flex-1 flex-col')}>
        <Unlisted key={taskId} taskId={taskId} />
      </div>
    )
  }

  let body
  if (view) {
    body = flow ? (
      <Flowchart view={view} selectedStepId={effectiveStepId} onSelectStep={handleSelectStep} />
    ) : (
      <Timeline view={view} />
    )
  } else if (error || away) {
    body = (
      <Empty className="mt-12">
        <EmptyHeader>
          <EmptyTitle>{t('page.unavailable')}</EmptyTitle>
          <EmptyDescription>{away ? t('page.hostAway') : error}</EmptyDescription>
        </EmptyHeader>
        {!away && (
          <Button size="sm" variant="outline" onClick={retry}>
            {t('page.retry')}
          </Button>
        )}
      </Empty>
    )
  } else {
    body = <ThreadSkeleton />
  }

  const restartStep = async (stepId: string) => {
    if (!task || !view || !stepId || away || restartingStep) return
    const targetHostId =
      taskHost(task.id) ??
      useTasksStore.getState().hosts[task.id] ??
      hostOfPath(task.projectPath) ??
      null
    const stepLabel = stepPrefixOf(view.workflow, stepId, i18n.language)
    setRestartingStep(true)
    try {
      await sendOnce({
        place: 'task-retrigger',
        hostId: targetHostId,
        scope: task.id,
        sent: [stepId, '', []],
        send: (requestId) =>
          useTasksStore.getState().request(targetHostId, () =>
            hostAt(targetHostId, 'tasks.retriggerStep', {
              taskId: task.id,
              stepId,
              requestId,
            }),
          ),
      })
      toast(t('workbench.retriggerSuccess', { step: stepLabel }), undefined, { tone: 'success' })
    } catch (reason) {
      toast(sendErrorMessage(reason), undefined, { tone: 'warning' })
    } finally {
      setRestartingStep(false)
    }
  }

  const leftSheet = (
    <div className={cn(SHEET, 'ks-session flex h-full min-h-0 flex-1 flex-col')}>
      <TaskBar
        task={task}
        view={view}
        flow={flow}
        inspectorOpen={inspectorOpen}
        onToggleInspector={toggleInspector}
        onRestartStep={
          view && effectiveStepId && task.status === 'cancelled'
            ? () => void restartStep(effectiveStepId)
            : undefined
        }
        restartStepDisabled={away || restartingStep}
      />
      {/* Single pinned top guidance bar whenever any step needs attention (zero duplicate NeedCards) */}
      {view && hasNeeds && <PinnedNeedsBar view={view} onFocusNeed={handleFocusNeed} />}
      {view?.pendingRemoteStops && view.pendingRemoteStops.length > 0 && (
        <PendingRemoteStopsBar view={view} />
      )}
      {/* Top Deliverables Card visible across both Flowchart & Timeline once the task ends */}
      {view && view.status !== 'running' && <TopDeliverablesCard view={view} />}
      {view && <KeptWorktreesCard view={view} />}
      {flow ? (
        // Isolate React Flow's internal z-indices so composer menus always stack above the graph.
        <div className="relative z-0 isolate flex min-h-0 flex-1 flex-col gap-2 px-5 pt-3 pb-3">
          {view && (
            <div data-thread-column="" className="mx-auto w-full max-w-(--thread-column)">
              <StartedFrom view={view} />
            </div>
          )}
          {body}
        </div>
      ) : (
        <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto">
          <div className="ks-thread ks-thread__column mx-auto w-full px-6 pt-4 pb-6">{body}</div>
        </div>
      )}
      <div className="relative z-10 px-5 pb-4">
        <div
          data-thread-column=""
          className="mx-auto flex w-full max-w-(--thread-column) flex-col gap-2"
        >
          {task.status !== 'running' && <EndedLine task={task} view={view} />}
          {task.status !== 'cancelled' && view?.status !== 'cancelled' && (
            <StepActionComposer
              key={task.id}
              task={task}
              view={view}
              selectedStepId={effectiveStepId}
              disabled={away}
            />
          )}
        </div>
      </div>
    </div>
  )

  const rightSheet =
    workbenchLayout.showInspector && view ? (
      <div className={cn(SHEET, 'flex h-full min-h-0 min-w-0 flex-1 flex-col')}>
        <TaskInspector
          overlay={workbenchLayout.showNarrowInspector}
          view={view}
          selectedStepId={effectiveStepId}
          tab={inspectorTab}
          onTabChange={setUserTab}
          focusNeed={focusNeed}
          onRestartStep={view.status === 'cancelled' ? (id) => void restartStep(id) : undefined}
          restartStepDisabled={away || restartingStep}
          onClose={() => {
            setInspectorPref(false)
            writeInspectorOpen(false)
          }}
        />
      </div>
    ) : workbenchLayout.showWideInspector ? (
      <div
        data-task-inspector-loading=""
        className={cn(SHEET, 'flex h-full min-h-0 min-w-0 flex-1 flex-col')}
      >
        <TopBar cornered={false}>
          <Skeleton className="h-4 w-28" />
        </TopBar>
        <div className="flex flex-1 flex-col gap-3 px-4 pt-4">
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-16 w-full" />
          <Skeleton className="h-4 w-1/2" />
        </div>
      </div>
    ) : null

  // Keep leftSheet mounted in a single stable ResizablePanel slot across wide toggles, narrow
  // overlays, and width breakpoint transitions so local UI state (cursor, scroll, flowchart
  // viewport, and composer focus) never resets.
  return (
    <div data-kettu-region="task" className="relative flex h-full min-h-0 flex-1">
      <ResizablePanelGroup
        orientation="horizontal"
        defaultLayout={defaultLayout}
        onLayoutChanged={onLayoutChanged}
        style={SHEET_PANEL}
        className="h-full min-h-0 flex-1"
      >
        <ResizablePanel
          id={TASK_MAIN_PANEL_ID}
          minSize={workbenchLayout.mainMinSize}
          style={SHEET_PANEL}
          className="flex min-w-0 flex-col"
        >
          <RowEndContext value={end && !(workbenchLayout.showWideInspector && rightSheet)}>
            {leftSheet}
          </RowEndContext>
        </ResizablePanel>
        {workbenchLayout.showWideInspector && rightSheet && (
          <>
            {/* Keep app-region-no-drag so the task workbench divider stays draggable across the title bar (#4110). */}
            <ResizableHandle
              withHandle
              className="app-region-no-drag w-(--sheet-gap) after:hidden"
            />
            <ResizablePanel
              id={TASK_INSPECTOR_PANEL_ID}
              defaultSize={TASK_INSPECTOR_DEFAULT_SIZE}
              minSize={TASK_INSPECTOR_MIN_WIDTH}
              maxSize="48%"
              style={SHEET_PANEL}
              className="flex min-w-0 flex-col"
            >
              {rightSheet}
            </ResizablePanel>
          </>
        )}
      </ResizablePanelGroup>
      {workbenchLayout.showNarrowInspector && rightSheet && (
        <div className="absolute inset-0 z-20 flex bg-(--bg-desk)">{rightSheet}</div>
      )}
    </div>
  )
}

/** The page of a task deleted since, or never on this host. */
/** The page of a task on no list: its lists load, one failed, its computer is away, or it is gone. */
function Unlisted({ taskId }: { taskId: string }) {
  const { t } = useTranslation('tasks')
  const absence = useTaskAbsence(taskId)
  // Opening the task again tries a list again that failed before.
  useLayoutEffect(() => retryTaskLists(taskId), [taskId])
  if (absence.kind === 'gone') return <Missing />
  if (absence.kind === 'loading') {
    return (
      <>
        <TopBar>
          <Skeleton className="h-4 w-48" />
        </TopBar>
        <div className="ks-thread__column mx-auto w-full px-8 pt-8">
          <ThreadSkeleton />
        </div>
      </>
    )
  }
  return (
    <div className="flex h-full flex-col">
      <TopBar>
        <span />
      </TopBar>
      <Empty className="flex-1">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Glyph icon={FlowIcon} size={18} />
          </EmptyMedia>
          <EmptyTitle>{t('page.unavailable')}</EmptyTitle>
          <EmptyDescription>
            {absence.kind === 'away' ? t('page.hostAway') : absence.error}
          </EmptyDescription>
        </EmptyHeader>
        {absence.kind === 'failed' && (
          <Button size="sm" variant="outline" onClick={() => retryTaskLists(taskId)}>
            {t('page.retry')}
          </Button>
        )}
      </Empty>
    </div>
  )
}

function Missing() {
  const { t } = useTranslation('tasks')
  return (
    <div className="flex h-full flex-col">
      <TopBar>
        <span />
      </TopBar>
      <Empty className="flex-1">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <Glyph icon={FlowIcon} size={18} />
          </EmptyMedia>
          <EmptyTitle>{t('page.missing')}</EmptyTitle>
          <EmptyDescription>{t('page.missingBody')}</EmptyDescription>
        </EmptyHeader>
        <Button size="sm" variant="outline" onClick={() => openNewSession(null, null)}>
          {t('page.newSession')}
        </Button>
      </Empty>
    </div>
  )
}

/**
 * The top bar: the ring and the task's name, which a click renames, its More menu, the workflow with
 * the step it is on, Needs you or how it ended; Flowchart | Timeline and inspector toggle on right.
 */
function TaskBar({
  task,
  view,
  flow,
  inspectorOpen,
  onToggleInspector,
  onRestartStep,
  restartStepDisabled = false,
}: {
  task: TaskSummary
  view: TaskView | undefined
  flow: boolean
  inspectorOpen: boolean
  onToggleInspector: () => void
  onRestartStep?: () => void
  restartStepDisabled?: boolean
}) {
  const { t } = useTranslation('tasks')
  const titleRef = useRef<HTMLButtonElement>(null)
  const rename = useRenaming(() => titleRef.current)
  const [width, setWidth] = useState(0)
  const measure = () => setWidth(titleRef.current?.getBoundingClientRect().width ?? 0)
  const [moreOpen, setMoreOpen] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const progress = progressText(task)
  return (
    <TopBar>
      <BarGroup className={cn('gap-2 overflow-x-clip', BAR_TITLE)}>
        <span className="grid w-4 shrink-0 place-items-center">
          <TaskRing task={task} size={16} />
        </span>
        {rename.renaming ? (
          <TaskTitleField
            task={task}
            onDone={rename.finish}
            style={{ minWidth: width }}
            className={TITLE_FIELD}
          />
        ) : (
          <Button
            ref={titleRef}
            variant="ghost"
            title={task.title}
            className={cn(TITLE_NAME, 'min-w-16')}
            onClick={() => {
              measure()
              rename.start()
            }}
          >
            <span className="truncate">{task.title}</span>
          </Button>
        )}
        <DropdownMenu
          open={moreOpen}
          onOpenChange={setMoreOpen}
          onOpenChangeComplete={rename.menu.onOpenChangeComplete}
        >
          <DropdownMenuTrigger
            render={
              <Button
                variant="quiet"
                size="icon-sm"
                aria-label={t('page.more')}
                title={t('page.more')}
                className="shrink-0"
              />
            }
          >
            <Icon icon={MoreHorizontalIcon} size={16} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" finalFocus={rename.menu.finalFocus}>
            <TaskMenuItems
              task={task}
              place="page"
              onRename={() => {
                measure()
                rename.menu.onRename()
              }}
              onRestartStep={onRestartStep}
              restartStepDisabled={restartStepDisabled}
              onCancel={() => setCancelling(true)}
              onDelete={() => setDeleting(true)}
            />
          </DropdownMenuContent>
        </DropdownMenu>
        <span className="ks-chip shrink-1000" title={workflowTitle(task, view)}>
          <Glyph icon={FlowIcon} size={13} />
          <span className="ks-chip__text truncate @max-[44rem]/top-bar:hidden">
            {workflowTitle(task, view)}
          </span>
          {progress && <span className="ks-chip__dim tabular-nums">{progress}</span>}
        </span>
        <TaskState task={task} />
      </BarGroup>
      <BarRoom />
      <BarGroup className="flex shrink-0 items-center gap-1.5">
        <SegmentedControl
          aria-label={t('page.view')}
          variant="tray"
          size="sm"
          value={flow ? 'flow' : 'timeline'}
          onChange={(value) => setTaskFlow(task.id, value === 'flow')}
          options={[
            { value: 'flow', label: t('page.flowchart') },
            { value: 'timeline', label: t('page.timeline') },
          ]}
        />
        <Button
          variant="quiet"
          size="icon-sm"
          aria-label={t('inspector.toggle')}
          title={t('inspector.toggle')}
          aria-pressed={inspectorOpen}
          onClick={onToggleInspector}
          className={cn('relative shrink-0', inspectorOpen && 'bg-hover text-primary')}
        >
          <Glyph icon={SidebarRightIcon} size={15} />
          {!inspectorOpen && task.needsYou && task.status === 'running' && (
            <span
              aria-hidden
              className="absolute top-1 right-1 size-1.5 rounded-full bg-attention-dot"
            />
          )}
        </Button>
      </BarGroup>
      <CancelTaskDialog task={task} open={cancelling} onOpenChange={setCancelling} />
      <DeleteTasksDialog
        tasks={[task]}
        open={deleting}
        onOpenChange={setDeleting}
        onDeleted={() => openNewSession(null, null)}
      />
    </TopBar>
  )
}

/** Needs you while something waits for the person, Stuck for a stuck step, or how it ended. */
function TaskState({ task }: { task: TaskSummary }) {
  const { t } = useTranslation('tasks')
  if (task.status === 'running') {
    if (task.error) {
      return (
        <span className="inline-flex shrink-0 items-center gap-1.5 text-hint font-medium text-danger">
          <Glyph icon={Alert02Icon} size={14} />
          {t('page.stuck')}
        </span>
      )
    }
    if (!task.needsYou) return null
    return (
      <span className="inline-flex shrink-0 items-center gap-2 text-hint font-medium text-attention">
        <span
          aria-hidden
          className="size-2 rounded-full bg-attention-dot shadow-[0_0_0_3px_var(--attention-halo)]"
        />
        {t('page.needsYou')}
      </span>
    )
  }
  return (
    <span
      className={cn(
        'shrink-0 text-hint',
        task.status === 'done' ? 'text-success' : 'text-(--shell-muted)',
      )}
    >
      {t(`ended.${task.status}`)}
    </span>
  )
}

/** In the composer's place once the task ended: how it ended, and its branch merged when it was. */
function EndedLine({ task, view }: { task: TaskSummary; view: TaskView | undefined }) {
  const pr = view?.deliverables?.find((d) => d.kind === 'pull_request')
  const reference = pr ? githubReferenceOf(pr.url) : null
  if (reference && task.status === 'done' && task.branch) {
    return <PullLine task={task} reference={reference} />
  }
  return <EndedText task={task} merged={false} />
}

function PullLine({ task, reference }: { task: TaskSummary; reference: GitHubReference }) {
  const hostId = hostOfPath(task.projectPath)
  const { data } = useReferenceData(reference, hostId)
  useEffect(() => loadReference(reference, false, hostId), [reference, hostId])
  return <EndedText task={task} merged={data?.kind === 'pull' && data.pr.state === 'merged'} />
}

function EndedText({ task, merged }: { task: TaskSummary; merged: boolean }) {
  const { t } = useTranslation('tasks')
  const done = task.status === 'done'
  const text = done
    ? task.branch
      ? t(merged ? 'composer.doneMerged' : 'composer.doneOn', { branch: task.branch })
      : t('composer.doneLine')
    : t(task.status === 'dropped' ? 'composer.droppedLine' : 'composer.cancelledLine')
  return (
    <p className="flex min-h-11 items-center justify-center gap-2 rounded-xl border border-(--thread-line) px-4 py-2.5 text-small text-(--thread-muted)">
      <Glyph
        icon={done ? (merged ? GitMergeIcon : CheckmarkCircle02Icon) : MinusSignCircleIcon}
        size={15}
        className={cn('shrink-0', done ? 'text-success' : 'text-tertiary')}
      />
      <span className="truncate">{text}</span>
    </p>
  )
}

/** Single pinned top guidance bar pointing directly to the waiting step in the right workbench. */
function PinnedNeedsBar({ view, onFocusNeed }: { view: TaskView; onFocusNeed: () => void }) {
  const { t, i18n } = useTranslation('tasks')
  const first = view.needs[0]
  if (!first) return null
  const isError = first.kind === 'stuck' || first.kind === 'end_merge'
  const stepLabel =
    first.kind === 'circuit_breaker'
      ? t('circuitBreaker.badgeLabel')
      : stepPrefixOf(view.workflow, first.stepId, i18n.language)
  const label =
    view.needs.length > 1
      ? t('workbench.needsBannerMulti', { count: view.needs.length, step: stepLabel })
      : t('workbench.needsBannerSingle', { step: stepLabel })
  return (
    <div className="shrink-0 border-b border-(--border-subtle) px-5 py-2">
      <div
        data-thread-column=""
        className={cn(
          'mx-auto flex w-full max-w-(--thread-column) items-center justify-between gap-2.5 rounded-xl px-3 py-2 text-small',
          isError
            ? 'bg-(--danger-tint) text-danger'
            : 'bg-[color-mix(in_srgb,var(--attention)_11%,transparent)] text-(--attention)',
        )}
      >
        <span className="inline-flex min-w-0 items-center gap-2 font-medium">
          {isError ? (
            <Glyph icon={Alert02Icon} size={14} className="shrink-0" />
          ) : (
            <span
              aria-hidden
              className="size-2 shrink-0 rounded-full bg-attention-dot shadow-[0_0_0_3px_var(--attention-halo)]"
            />
          )}
          <span className="truncate">{label}</span>
        </span>
        <Button size="xs" variant="outline" className="shrink-0" onClick={onFocusNeed}>
          <span>{t('workbench.needsBannerGo')}</span>
          <Glyph icon={ArrowRight01Icon} size={12} />
        </Button>
      </div>
    </div>
  )
}

/** Notice shown while one or more remote step sessions still wait to be stopped. */
function PendingRemoteStopsBar({ view }: { view: TaskView }) {
  const { t, i18n } = useTranslation('tasks')
  const pending = view.pendingRemoteStops
  if (!pending || pending.length === 0) return null
  const fmt = new Intl.ListFormat(i18n.language, { type: 'conjunction' })
  const offline = pending.filter((item) => (item.reason ?? 'offline') === 'offline')
  const retrying = pending.filter((item) => item.reason === 'failed')
  const line = (
    items: typeof pending,
    key: 'inspector.pendingRemoteStop' | 'inspector.pendingRemoteStopRetry',
  ) =>
    t(key, {
      hosts: fmt.format([...new Set(items.map((item) => item.hostName ?? item.hostId))]),
      steps: fmt.format([
        ...new Set(items.map((item) => stepPrefixOf(view.workflow, item.stepId, i18n.language))),
      ]),
      count: items.length,
    })
  const lines = [
    ...(offline.length > 0 ? [line(offline, 'inspector.pendingRemoteStop')] : []),
    ...(retrying.length > 0 ? [line(retrying, 'inspector.pendingRemoteStopRetry')] : []),
  ]
  return (
    <div className="shrink-0 border-b border-(--border-subtle) px-5 py-2">
      <div
        data-thread-column=""
        className="mx-auto flex w-full max-w-(--thread-column) flex-col gap-1.5 rounded-xl bg-[color-mix(in_srgb,var(--attention)_11%,transparent)] px-3 py-2 text-small text-(--attention)"
      >
        {lines.map((text, idx) => (
          <div key={idx} className="flex items-center gap-2">
            <Glyph icon={Alert02Icon} size={14} className="shrink-0" />
            <span className="min-w-0 font-medium">{text}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

const EMPTY_WORKFLOWS: WireWorkflowEntry[] = []

/** Pinned top Deliverables Card rendered once a task finishes, visible in both Flowchart and Timeline. */
function TopDeliverablesCard({ view }: { view: TaskView }) {
  const { t } = useTranslation('tasks')
  const hostId = hostOfPath(view.projectPath)
  const entries = useWorkflowsStore(
    (s) => s.byHost[workflowsKey(hostId)]?.entries ?? EMPTY_WORKFLOWS,
  )
  const libraryLoaded = useWorkflowsStore((s) => s.byHost[workflowsKey(hostId)]?.loaded === true)
  useEffect(() => {
    if (!libraryLoaded && view.status === 'done') {
      void useWorkflowsStore.getState().load(hostId)
    }
  }, [hostId, libraryLoaded, view.status])
  const [savingWorkflow, setSavingWorkflow] = useState(false)
  const [savedToLibrary, setSavedToLibrary] = useState(false)
  const deliverables = view.deliverables ?? []
  const isAdHocWorkflow =
    view.status === 'done' &&
    libraryLoaded &&
    !savedToLibrary &&
    !entries.some((entry) => entry.id === view.workflowId)

  if (deliverables.length === 0 && !isAdHocWorkflow) return null

  const handleSaveAsMyWorkflow = async () => {
    if (savingWorkflow) return
    setSavingWorkflow(true)
    try {
      const yamlText = serializeWorkflowToYamlV2(view.workflow)
      const prepared = prepareWorkflowForHostSave(yamlText, hostId)
      const saved = await hostAt(hostId, 'workflows.save', { text: prepared.text, approve: true })
      await useWorkflowsStore.getState().load(hostId)
      setSavedToLibrary(true)
      toast(t('workbench.savedWorkflowToast', { name: saved.entry.name }), undefined, {
        tone: 'success',
        ...(prepared.notice ? { description: prepared.notice } : {}),
      })
    } catch (reason) {
      toast(errorMessage(reason), undefined, { tone: 'warning' })
    } finally {
      setSavingWorkflow(false)
    }
  }

  return (
    <div className="shrink-0 border-b border-(--border-subtle) px-5 py-2.5">
      <div
        data-thread-column=""
        className="mx-auto flex w-full max-w-(--thread-column) flex-col gap-2 rounded-xl bg-(--thread-card) px-3.5 py-2.5 shadow-(--thread-card-shadow)"
      >
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-small font-semibold text-primary">
            <Glyph icon={CheckmarkCircle02Icon} size={14} className="text-success" />
            <span>{t('workbench.deliverablesTitle')}</span>
          </span>
          {isAdHocWorkflow && (
            <Button
              size="xs"
              variant="outline"
              disabled={savingWorkflow}
              onClick={() => void handleSaveAsMyWorkflow()}
            >
              <Glyph icon={BookmarkAdd01Icon} size={12} />
              <span>{t('workbench.saveWorkflow')}</span>
            </Button>
          )}
        </div>
        {deliverables.length > 0 && (
          <DeliverableRows
            deliverables={deliverables}
            panel={taskPanel(view.id)}
            projectPath={view.worktreePath ?? view.projectPath}
            local={hostId === null}
          />
        )}
      </div>
    </div>
  )
}

/**
 * Direct step intervention composer:
 * - When the selected step is currently running locally with a session, sends directly into that
 *   step's live conversation (`sessions.queue`).
 * - When the selected step is completed, waiting, stuck, input, or the task has ended, retriggers
 *   that step with the user's new input and optional attachments (`tasks.retriggerStep`).
 */
function StepActionComposer({
  task,
  view,
  selectedStepId,
  disabled,
}: {
  task: TaskSummary
  view: TaskView | undefined
  selectedStepId: string
  disabled: boolean
}) {
  const { t, i18n } = useTranslation('tasks')
  const { t: tc } = useTranslation('composer')
  const [uploadingByKey, setUploadingByKey] = useState<Record<string, number>>({})
  const [sendingByKey, setSendingByKey] = useState<Record<string, true>>({})
  const field = useRef<HTMLTextAreaElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const toolsTheme = useThemeComponent('composer.tools')
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const targetHostId =
    taskHost(task.id) ??
    useTasksStore.getState().hosts[task.id] ??
    hostOfPath(task.projectPath) ??
    null
  const activeStepId = resolveTaskComposerStepId(view, selectedStepId)
  const step = activeStepId ? view?.workflow.steps.find((s) => s.id === activeStepId) : undefined
  const round = view && step ? latestRound(view, step.id) : undefined
  const stepLabel = view && step ? stepPrefixOf(view.workflow, step.id, i18n.language) : task.title
  const sendMode = resolveTaskStepSendMode({
    taskStatus: task.status,
    viewStatus: view?.status,
    round,
  })
  const isSelectedRunningLocal = sendMode === 'queue'
  const viewStep = step ? view?.steps.find((s) => s.id === step.id) : undefined
  const summaryStep = step ? task.steps.find((s) => s.id === step.id) : undefined
  const heldByUser =
    view && view.updatedAt >= task.updatedAt
      ? (normalizeHeldByUser(round?.heldByUser) ?? normalizeHeldByUser(viewStep?.heldByUser))
      : normalizeHeldByUser(summaryStep?.heldByUser)
  const isSelectedHeld = isSelectedRunningLocal && heldByUser !== null
  const composerPlaceholder = isSelectedHeld
    ? t('workbench.sendToHeldStepPlaceholder', { step: stepLabel })
    : isSelectedRunningLocal
      ? t('workbench.sendToStepPlaceholder', { step: stepLabel })
      : t('workbench.retriggerPlaceholder', { step: stepLabel })
  const composerHint = isSelectedHeld
    ? t('workbench.sendToHeldStepHint', { step: stepLabel })
    : isSelectedRunningLocal
      ? t('workbench.sendToStepHint', { step: stepLabel })
      : t('workbench.retriggerHint', { step: stepLabel })
  const draftKey = activeStepId ? taskStepDraftKey(task.id, activeStepId) : null
  const draft = useTasksStore((s) =>
    activeStepId ? getTaskStepDraft(s.stepDrafts, task.id, activeStepId) : EMPTY_TASK_STEP_DRAFT,
  )
  const text = draft.text
  const attachments = draft.attachments
  const error = draft.error
  const uploading = draftKey !== null && (uploadingByKey[draftKey] ?? 0) > 0
  const sending = draftKey !== null && sendingByKey[draftKey] === true
  const off = disabled || !view || !step
  const canSend = !off && !sending && !uploading && canSubmitTaskStepDraft(sendMode, draft)

  const handleFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(event.target.files ?? [])
    event.target.value = ''
    if (isSelectedRunningLocal || picked.length === 0 || !activeStepId || !draftKey) return
    const targetTaskId = task.id
    const targetStepId = activeStepId
    const targetKey = draftKey
    setUploadingByKey((prev) => ({ ...prev, [targetKey]: (prev[targetKey] ?? 0) + 1 }))
    useTasksStore.getState().setStepDraftError(targetTaskId, targetStepId, null)
    try {
      const existingCount = getTaskStepDraft(
        useTasksStore.getState().stepDrafts,
        targetTaskId,
        targetStepId,
      ).attachments.length
      const result = await readStepAttachments(picked, existingCount, {
        hostId: targetHostId,
      })
      if (!useTasksStore.getState().summaries[targetTaskId]) {
        for (const item of result.drafts) {
          void removeStepAttachment(item, { hostId: targetHostId })
        }
        return
      }
      if (result.drafts.length > 0) {
        const overflow = useTasksStore
          .getState()
          .appendStepDraftAttachments(
            targetTaskId,
            targetStepId,
            result.drafts,
            MAX_STEP_INPUT_ATTACHMENTS,
          )
        for (const item of overflow) {
          void removeStepAttachment(item, { hostId: targetHostId })
        }
      }
      if (result.errors.length > 0) {
        useTasksStore
          .getState()
          .setStepDraftError(targetTaskId, targetStepId, result.errors.join(' · '))
      }
    } finally {
      if (mountedRef.current) {
        setUploadingByKey((prev) => {
          const nextCount = Math.max(0, (prev[targetKey] ?? 0) - 1)
          if (nextCount === 0) {
            if (!(targetKey in prev)) return prev
            const next = { ...prev }
            delete next[targetKey]
            return next
          }
          return { ...prev, [targetKey]: nextCount }
        })
      }
    }
  }

  const handleRemoveAttachment = (item: StepAttachmentDraft) => {
    if (!activeStepId || sending) return
    void removeStepAttachment(item, { hostId: targetHostId })
    useTasksStore.getState().removeStepDraftAttachment(task.id, activeStepId, item.id)
  }

  const send = async () => {
    if (!canSend || !view || !step || !draftKey) return
    const targetTaskId = task.id
    const targetStepId = step.id
    const targetKey = draftKey
    const targetStepLabel = stepLabel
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
    setSendingByKey((prev) => ({ ...prev, [targetKey]: true }))
    const forgetError = () =>
      useTasksStore.getState().setStepDraftError(targetTaskId, targetStepId, null)
    forgetError()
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
          onArrived: () => {
            clearSent()
            forgetError()
          },
        })
        clearSent()
      } else {
        const currentDrafts = liveDraft.attachments
        const submittedAttachmentIds = new Set(currentDrafts.map((item) => item.id))
        let readyAttachments: StepAttachmentDraft['attachment'][] = []
        if (currentDrafts.length > 0) {
          const prepared = await ensureStepAttachmentsUploaded(currentDrafts, {
            hostId: targetHostId,
          })
          if (useTasksStore.getState().summaries[targetTaskId]) {
            useTasksStore
              .getState()
              .mergeStepDraftAttachments(targetTaskId, targetStepId, prepared.drafts)
          }
          if (!prepared.ok) {
            if (useTasksStore.getState().summaries[targetTaskId]) {
              useTasksStore.getState().setStepDraftError(targetTaskId, targetStepId, prepared.error)
            }
            return
          }
          readyAttachments = prepared.attachments
        }
        const clearSent = () =>
          useTasksStore.getState().clearStepDraft(targetTaskId, targetStepId, {
            mode: 'all',
            onlyIfTextEquals: sentText,
            onlyIfTextVersion: sentTextVersion,
            onlyAttachmentIds: submittedAttachmentIds,
          })
        await sendOnce({
          place: 'task-retrigger',
          hostId: targetHostId,
          scope: targetTaskId,
          sent: [targetStepId, trimmed, readyAttachments],
          send: (requestId) =>
            useTasksStore.getState().request(targetHostId, () =>
              hostAt(targetHostId, 'tasks.retriggerStep', {
                taskId: targetTaskId,
                stepId: targetStepId,
                ...(trimmed ? { text: trimmed } : {}),
                ...(readyAttachments.length > 0 ? { attachments: readyAttachments } : {}),
                requestId,
              }),
            ),
          onArrived: () => {
            clearSent()
            forgetError()
          },
        })
        clearSent()
        toast(t('workbench.retriggerSuccess', { step: targetStepLabel }), undefined, {
          tone: 'success',
        })
      }
    } catch (reason) {
      if (useTasksStore.getState().summaries[targetTaskId]) {
        useTasksStore
          .getState()
          .setStepDraftError(targetTaskId, targetStepId, sendErrorMessage(reason))
      }
    } finally {
      if (mountedRef.current) {
        setSendingByKey((prev) => {
          if (!(targetKey in prev)) return prev
          const next = { ...prev }
          delete next[targetKey]
          return next
        })
      }
    }
  }

  return (
    <div className="flex flex-col gap-1.5">
      {error && (
        <p role="alert" className="px-1 text-xs text-danger">
          {error}
        </p>
      )}
      {attachments.length > 0 && (
        <div className="flex flex-wrap gap-1.5 px-1">
          {attachments.map((item) => (
            <span
              key={item.id}
              title={item.error}
              className={cn(
                'inline-flex max-w-full items-center gap-1 rounded-md px-2 py-0.5 text-[calc(11px*var(--ui-scale))]',
                item.error
                  ? 'border border-danger/40 bg-(--danger-tint) text-danger'
                  : 'bg-subtle text-primary',
              )}
            >
              <Glyph
                icon={
                  item.error
                    ? Alert02Icon
                    : item.attachment.kind === 'image'
                      ? Image01Icon
                      : File01Icon
                }
                size={11}
                className={cn('shrink-0', item.error ? 'text-danger' : 'text-secondary')}
              />
              <span className="max-w-36 truncate">{item.attachment.name}</span>
              <button
                type="button"
                aria-label="Remove attachment"
                disabled={sending}
                onClick={() => handleRemoveAttachment(item)}
                className="text-tertiary hover:text-danger disabled:opacity-45"
              >
                <Glyph icon={Cancel01Icon} size={10} />
              </button>
            </span>
          ))}
        </div>
      )}
      <div data-kettu-region="composer" className="kettu-composer">
        <ThemeRegionBackground region="composer" />
        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(event) => void handleFiles(event)}
        />
        <ChatComposer
          approvalModes={[]}
          addSections={[]}
          models={[]}
          voice={false}
          tools={toolsTheme && ((controls) => <ThemedTools of={toolsTheme} controls={controls} />)}
          onFieldFocus={() => field.current?.focus()}
          field={
            <textarea
              ref={field}
              value={text}
              disabled={off}
              rows={2}
              aria-label={composerPlaceholder}
              placeholder={composerPlaceholder}
              onChange={(event) => {
                if (!activeStepId) return
                useTasksStore.getState().setStepDraftText(task.id, activeStepId, event.target.value)
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  void send()
                }
              }}
              className="ui-ccc__message field-sizing-content max-h-[36vh] min-h-[calc(var(--thread-prose-size,14px)*2.6)] w-full resize-none bg-transparent outline-none disabled:cursor-default"
            />
          }
          send={
            <SendFace
              state="send"
              aria-label={
                isSelectedRunningLocal ? t('workbench.sendToStep') : t('workbench.retriggerButton')
              }
              title={
                isSelectedRunningLocal ? t('workbench.sendToStep') : t('workbench.retriggerButton')
              }
              disabled={!canSend}
              onClick={() => void send()}
            >
              <Glyph icon={isSelectedRunningLocal ? ArrowUp02Icon : RefreshIcon} size={16} />
            </SendFace>
          }
          labels={{
            composer: t('composer.label'),
            add: t('workbench.inputAttach'),
            voiceInput: tc('controls.voiceInput'),
            discardRecording: tc('controls.discardRecording'),
            useRecording: tc('controls.useRecording'),
          }}
          foot={
            <div className="ui-as-composer__tray kettu-tray">
              <TrayStyles />
              <span className="kettu-tray__group">
                {!isSelectedRunningLocal && (
                  <button
                    type="button"
                    disabled={
                      off ||
                      sending ||
                      uploading ||
                      attachments.length >= MAX_STEP_INPUT_ATTACHMENTS
                    }
                    onClick={() => fileInputRef.current?.click()}
                    className="ui-as-tray-link text-secondary hover:text-primary disabled:opacity-45"
                  >
                    <Glyph icon={Attachment01Icon} size={13} />
                    <span>{t('workbench.inputAttach')}</span>
                  </button>
                )}
                {task.branch && (
                  <span className="ui-as-tray-link pointer-events-none">
                    <Glyph icon={GitBranchIcon} size={13} />
                    <span className="truncate font-mono">{task.branch}</span>
                  </span>
                )}
              </span>
              <span className="kettu-tray__group ml-auto">
                <span className="truncate px-1.5 text-hint text-(--shell-faint)">
                  {composerHint}
                </span>
              </span>
            </div>
          }
        />
      </div>
    </div>
  )
}
