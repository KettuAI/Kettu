import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  Alert02Icon,
  ArrowUp02Icon,
  CheckmarkCircle02Icon,
  FlowIcon,
  GitBranchIcon,
  GitMergeIcon,
  MinusSignCircleIcon,
  MoreHorizontalIcon,
  SidebarRightIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useDefaultLayout } from 'react-resizable-panels'
import { useShallow } from 'zustand/react/shallow'
import { githubReferenceOf, type GitHubReference } from '@shared/git'
import type { TaskSummary, TaskView } from '@shared/workflow'
import { Icon } from '@renderer/components/affect/app-shell'
import { ChatComposer } from '@renderer/components/affect/chat-composer'
import { SegmentedControl } from '@renderer/components/affect/segmented-control'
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
import { useReferenceData } from '@renderer/features/git/gh-reference-data'
import { TrayStyles } from '@renderer/features/session/composer/affect-styles'
import { ThreadSkeleton } from '@renderer/features/session/session-states'
import { Glyph } from '@renderer/features/shell/glyph'
import { useNarrowWindow } from '@renderer/features/shell/narrow'
import { SHEET, SHEET_PANEL } from '@renderer/features/shell/sheet'
import { NoDrag, TopBar } from '@renderer/features/shell/top-bar'
import { useRenaming } from '@renderer/features/sidebar/use-renaming'
import { errorMessage, host } from '@renderer/lib/host'
import { hostOfPath } from '@renderer/lib/host-paths'
import { layoutStorage } from '@renderer/lib/storage'
import { cn } from '@renderer/lib/utils'
import { loadReference } from '@renderer/stores/git'
import { isAway, useOtherHost } from '@renderer/stores/hosts'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { openNewSession, setTaskFlow } from '@renderer/stores/view'
import { Flowchart } from './flowchart'
import { progressText, workflowTitle } from './model'
import { CancelTaskDialog, DeleteTaskDialog, TaskMenuItems, TaskTitleField } from './task-menu'
import { updateTask } from './actions'
import { TaskInspector, type TaskInspectorTab } from './task-inspector'
import { TaskRing } from './task-ring'
import { StartedFrom, Timeline } from './timeline'
import { useTaskSessions, useTaskView } from './use-task'

const PANEL_OPEN_KEY = 'kettu:task-inspector-open'
const PANEL_DEFAULT_SIZE = '384px'
const PANEL_MIN_WIDTH = 320
const MAIN_MIN_WIDTH = 420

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

function defaultStepOf(view: TaskView): string {
  const active =
    view.needs[0]?.stepId ??
    view.steps.find((s) => s.state === 'running' || s.state === 'needs_you' || s.state === 'error')
      ?.id ??
    [...view.steps].reverse().find((s) => s.state === 'done')?.id ??
    view.workflow.steps[0]?.id ??
    ''
  return active
}

/**
 * Plan A native dual-sheet Task workbench:
 * - Left independent SHEET: 52px top bar (TaskRing, title, workflow chip, Flowchart | Timeline
 *   switch, inspector toggle), top-down vertical flowchart or timeline, and bottom NotesComposer.
 * - Right independent SHEET: flush 52px TaskInspector with Step / Needs / Deliverables / Host & Pin.
 */
export default function TaskPage({ taskId, flow }: { taskId: string; flow: boolean }) {
  const { t } = useTranslation('tasks')
  const task = useTasksStore((s) => s.summaries[taskId])
  const listLoaded = useTasksStore((s) => s.loaded)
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
  const [inspectorPref, setInspectorPref] = useState<boolean | null>(null)
  const [selectedStepId, setSelectedStepId] = useState<string | null>(null)
  const [userTab, setUserTab] = useState<TaskInspectorTab | null>(null)

  const { defaultLayout, onLayoutChanged } = useDefaultLayout({
    id: 'kettu-task-workbench',
    storage: layoutStorage,
  })

  const hasNeeds = !!view && view.status === 'running' && view.needs.length > 0
  const inspectorOpen = inspectorPref ?? (hasNeeds ? true : readInspectorOpen())
  const inspectorTab: TaskInspectorTab = userTab ?? (hasNeeds ? 'needs' : 'step')

  const effectiveStepId = useMemo(() => {
    if (!view) return ''
    if (selectedStepId && view.workflow.steps.some((s) => s.id === selectedStepId)) {
      return selectedStepId
    }
    return defaultStepOf(view)
  }, [view, selectedStepId])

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
    if (view?.status === 'running' && view.needs.some((n) => n.stepId === stepId)) {
      setUserTab('needs')
    } else if (inspectorTab !== 'pin') {
      setUserTab('step')
    }
  }

  // The timeline opens at its end, as a thread does, where what waits for you is.
  const scroller = useRef<HTMLDivElement>(null)
  const ready = !!view
  useLayoutEffect(() => {
    const element = scroller.current
    if (ready && element) element.scrollTop = element.scrollHeight
  }, [ready, flow])

  // Shown, it counts as read.
  const unread = task?.unread === true
  useEffect(() => {
    if (unread) void updateTask(taskId, { unread: false }).catch(() => {})
  }, [unread, taskId])

  if (!task) {
    return listLoaded ? (
      <div className={cn(SHEET, 'flex h-full min-h-0 flex-1 flex-col')}>
        <Missing />
      </div>
    ) : (
      <div className={cn(SHEET, 'flex h-full min-h-0 flex-1 flex-col')}>
        <TopBar>
          <Skeleton className="h-4 w-48" />
        </TopBar>
        <div className="ks-thread__column mx-auto w-full px-8 pt-8">
          <ThreadSkeleton />
        </div>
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

  const leftSheet = (
    <div className={cn(SHEET, 'ks-session flex h-full min-h-0 flex-1 flex-col')}>
      <TaskBar
        task={task}
        view={view}
        flow={flow}
        inspectorOpen={inspectorOpen}
        onToggleInspector={toggleInspector}
      />
      {flow ? (
        // The vertical flowchart's canvas fills the sheet and pans/zooms smoothly.
        <div className="flex min-h-0 flex-1 flex-col gap-2 px-5 pt-3 pb-3">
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
      <div className="px-5 pb-4">
        <div data-thread-column="" className="mx-auto w-full max-w-(--thread-column)">
          {task.status === 'running' ? (
            <NotesComposer task={task} view={view} disabled={away} />
          ) : (
            <EndedLine task={task} view={view} />
          )}
        </div>
      </div>
    </div>
  )

  const showInspector = !!view && inspectorOpen
  if (!showInspector) return leftSheet

  const rightSheet = (
    <div className={cn(SHEET, 'flex h-full min-h-0 flex-col')}>
      <TaskInspector
        view={view}
        selectedStepId={effectiveStepId}
        tab={inspectorTab}
        onTabChange={setUserTab}
        onClose={() => {
          setInspectorPref(false)
          writeInspectorOpen(false)
        }}
      />
    </div>
  )

  if (narrow) {
    return (
      <div className="relative flex h-full min-h-0 flex-1">
        {leftSheet}
        <div className="absolute inset-0 z-20 flex bg-(--bg-desk)">{rightSheet}</div>
      </div>
    )
  }

  return (
    <ResizablePanelGroup
      orientation="horizontal"
      defaultLayout={defaultLayout}
      onLayoutChanged={onLayoutChanged}
      className="h-full min-h-0 flex-1"
    >
      <ResizablePanel
        id="task-main"
        minSize={MAIN_MIN_WIDTH}
        style={SHEET_PANEL}
        className="flex min-w-0 flex-col"
      >
        {leftSheet}
      </ResizablePanel>
      {/* 补齐 app-region-no-drag，修复 #4110 任务工作台分隔条在标题栏区域无法拖动的问题。 */}
      <ResizableHandle className="app-region-no-drag w-2 bg-transparent after:hidden" />
      <ResizablePanel
        id="task-inspector"
        defaultSize={PANEL_DEFAULT_SIZE}
        minSize={PANEL_MIN_WIDTH}
        maxSize="48%"
        style={SHEET_PANEL}
        className="flex min-w-0 flex-col"
      >
        {rightSheet}
      </ResizablePanel>
    </ResizablePanelGroup>
  )
}

/** The page of a task deleted since, or never on this host. */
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
}: {
  task: TaskSummary
  view: TaskView | undefined
  flow: boolean
  inspectorOpen: boolean
  onToggleInspector: () => void
}) {
  const { t } = useTranslation('tasks')
  const titleRef = useRef<HTMLButtonElement>(null)
  const rename = useRenaming(() => titleRef.current)
  const [width, setWidth] = useState(0)
  const [moreOpen, setMoreOpen] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const progress = progressText(task)
  return (
    <TopBar>
      <NoDrag className="min-w-0 gap-2 overflow-x-clip">
        <span className="grid w-4 shrink-0 place-items-center">
          <TaskRing task={task} size={16} />
        </span>
        {rename.renaming ? (
          <TaskTitleField
            task={task}
            onDone={rename.finish}
            style={{ minWidth: Math.max(width - 5, 0) }}
            className="ks-title mx-[2.5px] field-sizing-content h-[23px] rounded-sm bg-transparent px-[1.5px] py-0 font-sans text-label font-medium outline-[1.5px] outline-offset-1 outline-edit-ring outline-solid selection:bg-edit-selection aria-invalid:outline-danger"
          />
        ) : (
          <Button
            ref={titleRef}
            variant="ghost"
            title={task.title}
            className="ks-title -mx-1 h-7 min-w-16 shrink-10 rounded-md px-1 font-sans text-label font-medium focus-visible:outline-[1.5px] focus-visible:-outline-offset-[1.5px] focus-visible:outline-edit-ring focus-visible:outline-solid active:not-aria-[haspopup]:translate-y-0"
            onClick={() => {
              setWidth(titleRef.current?.offsetWidth ?? 0)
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
                setWidth(titleRef.current?.offsetWidth ?? 0)
                rename.menu.onRename()
              }}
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
      </NoDrag>
      <span className="flex-1" />
      <NoDrag className="flex shrink-0 items-center gap-1.5">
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
      </NoDrag>
      <CancelTaskDialog task={task} open={cancelling} onOpenChange={setCancelling} />
      <DeleteTaskDialog
        task={task}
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

/**
 * Adds a note to the task: Kettu hands it to the steps at work and to every step after them, and
 * it moves nothing. An ended task takes no more.
 */
function NotesComposer({
  task,
  view,
  disabled,
}: {
  task: TaskSummary
  view: TaskView | undefined
  disabled: boolean
}) {
  const { t } = useTranslation('tasks')
  const { t: tc } = useTranslation('composer')
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  const ended = task.status !== 'running'
  const off = ended || disabled || !view
  const send = async () => {
    const note = text.trim()
    if (!note || sending || off) return
    setSending(true)
    setError(null)
    try {
      const next = await host('tasks.note', { taskId: task.id, text: note })
      useTasksStore.getState().receive(next, useTasksStore.getState().hosts[task.id] ?? null)
      setText('')
    } catch (reason) {
      setError(errorMessage(reason))
    } finally {
      setSending(false)
    }
  }
  return (
    <div className="flex flex-col gap-2">
      {error && (
        <p role="alert" className="px-1 text-xs text-danger">
          {error}
        </p>
      )}
      <div data-kettu-region="composer" className="kettu-composer">
        <ChatComposer
          approvalModes={[]}
          addSections={[]}
          addDisabled={t('composer.textOnly')}
          models={[]}
          voice={false}
          onFieldFocus={() => field.current?.focus()}
          field={
            <textarea
              ref={field}
              value={text}
              disabled={off}
              rows={2}
              aria-label={t('composer.label')}
              placeholder={ended ? t('composer.ended') : t('composer.placeholder')}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault()
                  void send()
                }
              }}
              className="ui-ccc__message field-sizing-content max-h-[40vh] min-h-[calc(var(--thread-prose-size,14px)*3.1)] w-full resize-none bg-transparent outline-none disabled:cursor-default"
            />
          }
          send={
            <button
              type="button"
              className="ui-ccc__send kettu-send"
              aria-label={t('composer.send')}
              title={t('composer.send')}
              disabled={off || sending || !text.trim()}
              onClick={() => void send()}
            >
              <Glyph icon={ArrowUp02Icon} size={16} />
            </button>
          }
          labels={{
            composer: t('composer.label'),
            add: t('composer.textOnly'),
            voiceInput: tc('controls.voiceInput'),
            discardRecording: tc('controls.discardRecording'),
            useRecording: tc('controls.useRecording'),
          }}
          foot={
            <div className="ui-as-composer__tray kettu-tray">
              <TrayStyles />
              <span className="kettu-tray__group">
                {task.branch && (
                  <span className="ui-as-tray-link pointer-events-none">
                    <Glyph icon={GitBranchIcon} size={13} />
                    <span className="truncate font-mono">{task.branch}</span>
                  </span>
                )}
              </span>
              <span className="kettu-tray__group ml-auto">
                <span className="truncate px-1.5 text-hint text-(--shell-faint)">
                  {t('composer.noAdvance')}
                </span>
              </span>
            </div>
          }
        />
      </div>
    </div>
  )
}
