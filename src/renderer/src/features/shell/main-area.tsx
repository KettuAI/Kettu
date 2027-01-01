import {
  memo,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import { useShallow } from 'zustand/react/shallow'
import { lazyPart, useReadyValue, type LazyPartHandle } from '@renderer/components/lazy-part'
import { PartBoundary } from '@renderer/components/part-boundary'
import { ErrorBoundary, ErrorBoundaryFallback } from '@renderer/components/ui/error-boundary'
import { OverviewLoading } from '@renderer/features/overview/overview-loading'
import { LaunchState } from '@renderer/features/shell/launch-state'
import { useNarrowWindow, usePhoneWindow } from '@renderer/features/shell/narrow'
import { SHEET } from '@renderer/features/shell/sheet'
import { SidePanelArea } from '@renderer/features/shell/side-panel-area'
import { TopBar } from '@renderer/features/shell/top-bar'
import { allPanes, focusedPane, type Layout } from '@renderer/features/split/layout'
import { SplitRestingContext } from '@renderer/features/split/pane-context'
import { asideBox } from '@renderer/features/split/resting-box'
import { SplitView } from '@renderer/features/split/split-view'
import { hostOfPath } from '@renderer/lib/host-paths'
import { cn } from '@renderer/lib/utils'
import { newBotDraftKey } from '@renderer/stores/form-drafts'
import { holdFlushes } from '@renderer/stores/frame-batch'
import { loadProjectRepositories, showProjects, useGitStore } from '@renderer/stores/git'
import { allowsTerminal, useHostsStore } from '@renderer/stores/hosts'
import { useLaunchLists } from '@renderer/stores/launch-lists'
import {
  findProjectForRepoPath,
  isPathWithinRepo,
  isProjectRepository,
  isSingleRootRepoProject,
  needsRepositorySummaries,
  resolveActiveRepository,
  sameRepoPath,
} from '@renderer/stores/project-repos'
import { activeProjects, useProjectsStore } from '@renderer/stores/projects'
import { botOfChatSession, openBotChat } from '@renderer/features/bots/open-bot-chat'
import {
  openNewSession,
  paneProjectPath,
  panelOf,
  resolveSplitSidePanel,
  sessionsShown,
  shownLayoutSessions,
  shownProjects,
  taskPanel,
  useViewStore,
  type MainView,
} from '@renderer/stores/view'
import { taskFrom, useTasksStore } from '@renderer/stores/tasks'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useSessionFolder } from '@renderer/lib/session-folder'

const OverviewPage = lazyPart(() => import('@renderer/features/overview/overview-page'))
const UsagePage = lazyPart(() => import('@renderer/features/usage/usage-page'))
const RoutinesPage = lazyPart(() => import('@renderer/features/routines/routines-page'))
const RoutinePage = lazyPart(() => import('@renderer/features/routines/routine-page'))
const BotWorkbench = lazyPart(() => import('@renderer/features/bots/bot-workbench'))
const NewBotPage = lazyPart(() => import('@renderer/features/bots/new-bot-page'))
const ArtifactsPage = lazyPart(() => import('@renderer/features/artifacts/artifacts-page'))
const ArtifactViewer = lazyPart(() => import('@renderer/features/artifacts/artifact-viewer'))
const MarketplacePage = lazyPart(() => import('@renderer/features/marketplace/marketplace-page'))
const TaskPage = lazyPart(() => import('@renderer/features/tasks/task-page'))
const WorkflowEditorPage = lazyPart(() => import('@renderer/features/workflows/workflow-editor'))
const PluginPage = lazyPart(() => import('@renderer/features/slots/plugin-page'))
const RemoteDesktopHub = lazyPart(
  () => import('@renderer/features/remote-desktop/remote-desktop-hub'),
)
const RemoteDesktopPage = lazyPart(
  () => import('@renderer/features/remote-desktop/remote-desktop-page'),
)

function mainResetKey(main: MainView): string {
  switch (main.kind) {
    case 'session':
      return `session:${main.sessionId}`
    case 'new':
      return `new:${main.hostId ?? ''}:${main.parentId ?? ''}:${main.noProject ? '1' : '0'}`
    case 'bot':
      return `bot:${main.botId}`
    case 'bot-edit':
      return `bot-edit:${main.botId ?? 'new'}:${main.hostId ?? ''}:${main.example ?? ''}`
    case 'routine':
      return `routine:${main.routineId ?? 'new'}:${main.projectPath ?? ''}`
    case 'artifact':
      return `artifact:${main.id}:${main.history ? '1' : '0'}`
    case 'artifacts':
      return `artifacts:${main.deleted ? '1' : '0'}`
    case 'marketplace':
      return `marketplace:${main.hostId ?? ''}:${main.tab ?? ''}:${main.subtab ?? ''}:${main.item ?? ''}`
    case 'task':
      return `task:${main.taskId}:${main.flow ? '1' : '0'}`
    case 'workflow-editor':
      return `workflow:${main.hostId ?? ''}:${main.workflowId ?? 'new'}`
    case 'remote-desktop-hub':
      return 'remote-desktop-hub'
    case 'remote-desktop':
      return `remote-desktop:${main.hostId ?? 'self'}`
    case 'plugin-page':
      return `plugin-page:${main.hostId ?? ''}/${main.pluginId}/${main.viewId}`
    default:
      return main.kind
  }
}

function mainLazyPart(main: MainView, redirectedBotId: string | null): LazyPartHandle | null {
  if (redirectedBotId !== null) return BotWorkbench
  switch (main.kind) {
    case 'overview':
      return OverviewPage
    case 'usage':
      return UsagePage
    case 'routines':
      return RoutinesPage
    case 'routine':
      return RoutinePage
    case 'bot':
      return BotWorkbench
    case 'bot-edit':
      return main.botId !== null ? BotWorkbench : NewBotPage
    case 'artifacts':
      return ArtifactsPage
    case 'artifact':
      return ArtifactViewer
    case 'marketplace':
      return MarketplacePage
    case 'task':
      return TaskPage
    case 'workflow-editor':
      return WorkflowEditorPage
    case 'remote-desktop-hub':
      return RemoteDesktopHub
    case 'remote-desktop':
      return RemoteDesktopPage
    case 'plugin-page':
      return PluginPage
    default:
      return null
  }
}

/**
 * What the main area shows: the split of sessions and New session, Inbox, the usage page, the routines
 * pages, the Artifacts page, an artifact, the Marketplace or a task. A page shows alone, and the
 * split waits as it was.
 */
export function MainArea() {
  // Defer heavy workspace/session switching via React's concurrent transition so sidebar selection
  // highlights paint immediately on the click frame and rapid clicks interrupt intermediate renders.
  const live = useViewStore(
    useShallow((s) => ({
      main: s.main,
      layout: s.layout,
      projectPath: s.projectPath,
      visiblePanes: s.visiblePanes,
      retainedSidePanel: s.retainedSidePanel,
      settingsOpen: s.settings.open,
      createdHandoffSeq: s.createdHandoffSeq,
    })),
  )
  const deferred = useDeferredValue(live)
  // Created-session handoff moves panels, floating board state, and pending bindings atomically;
  // commit it immediately instead of rendering a stale New session frame while layout catches up.
  const active = live.createdHandoffSeq !== deferred.createdHandoffSeq ? live : deferred
  // What other sessions write meanwhile waits until the view just chosen is drawn.
  const drawing = active !== live
  useLayoutEffect(() => (drawing ? holdFlushes() : undefined), [drawing])
  const activeSessionId = active.main.kind === 'session' ? active.main.sessionId : null
  const activeBotOfShown = useSessionsStore((s) => {
    if (!activeSessionId) return null
    const summary = s.byId[activeSessionId]
    return summary ? botOfChatSession(summary) : null
  })
  // Hold the previous page while a lazy target page chunk loads so cold switches never flash blank.
  const shown = useReadyValue(active, mainLazyPart(active.main, activeBotOfShown), {
    canHold: (previous) => previous.main.kind !== 'launch',
  })
  return (
    <ErrorBoundary
      label="main-area"
      resetKey={mainResetKey(shown.main)}
      fallback={({ error, reset }) => (
        <PageSheet>
          <div className="flex h-full min-h-0 flex-col">
            <TopBar>{null}</TopBar>
            <ErrorBoundaryFallback
              error={error}
              onRetry={reset}
              onRecover={() => openNewSession(null, null)}
              className="min-h-0 flex-1"
            />
          </div>
        </PageSheet>
      )}
    >
      <MainAreaContent
        main={shown.main}
        layout={shown.layout}
        selected={shown.projectPath}
        visiblePanes={shown.visiblePanes}
        retainedSidePanel={shown.retainedSidePanel}
        settingsOpen={shown.settingsOpen}
      />
    </ErrorBoundary>
  )
}

const MainAreaContent = memo(function MainAreaContent({
  main,
  layout,
  selected,
  visiblePanes,
  retainedSidePanel,
  settingsOpen,
}: {
  main: MainView
  layout: Layout
  selected: string | null
  visiblePanes: string[]
  retainedSidePanel: ReturnType<typeof useViewStore.getState>['retainedSidePanel']
  settingsOpen: boolean
}) {
  const projects = useProjectsStore((s) => s.projects)
  const paths = useMemo(
    () => shownProjects({ layout, visiblePanes, projectPath: selected }, projects),
    [layout, visiblePanes, selected, projects],
  )
  const shownSessions = useMemo(
    () =>
      shownLayoutSessions({
        main,
        layout,
        visiblePanes,
        settings: { open: settingsOpen },
      }).join('\n'),
    [main, layout, visiblePanes, settingsOpen],
  )
  const selectedRepos = useGitStore((s) => s.selectedRepo)
  // The worktrees the sessions in view work in, which their panels follow.
  const worktrees = useSessionsStore((s) =>
    shownSessions
      .split('\n')
      .flatMap((id) => {
        const wt = s.byId[id]?.worktree
        if (!wt?.path) return []
        if (wt.repositories && wt.repositories.length > 0) {
          const picked = selectedRepos[wt.path]
          const matched = picked
            ? wt.repositories.find((entry) => sameRepoPath(entry.path, picked))
            : undefined
          if (matched) return [matched.path]
          const cwd = wt.cwd ?? wt.path
          const cwdRepo = wt.repositories.find((entry) => isPathWithinRepo(cwd, entry.path))
          return [cwdRepo?.path ?? wt.repositories[0]!.path]
        }
        return [wt.path]
      })
      .join('\n'),
  )
  // The worktree the latest workflow of each session in view left its files in, once it ended: its
  // card counts what is not committed there. Older cards are history and read nothing.
  const leftIn = useTasksStore((s) =>
    shownSessions
      .split('\n')
      .flatMap((id) => {
        const task = id ? taskFrom(s.summaries, id) : undefined
        return task?.worktreePath && task.status !== 'running' ? [task.worktreePath] : []
      })
      .join('\n'),
  )
  // Which project each extra folder in view is worked in from, one `folder\0project` a line.
  const startedFrom = useSessionsStore((s) =>
    allPanes(layout)
      .flatMap(({ view }) => {
        const place = view.kind === 'session' ? s.byId[view.sessionId] : view
        return place?.projectPath && place.projectOwner
          ? [`${place.projectPath}\0${place.projectOwner}`]
          : []
      })
      .join('\n'),
  )
  const focused = focusedPane(layout).view
  const focusedFolder = useSessionFolder(focused.kind === 'session' ? focused.sessionId : null)
  const narrow = useNarrowWindow()
  const phone = usePhoneWindow()
  const compactPane = phone || narrow
  // Re-evaluate retained split side panels when remote host terminal permissions change.
  const hostsStatus = useHostsStore((s) => s.status)
  const sidePane = useViewStore((s) => s.sidePane)
  const sideTabs = useViewStore((s) => s.sideTabs)
  // 仅在普通会话分屏视图下订阅 botPagePanel，避免 Bot 页挂载/切换话题写入 botPagePanel 时级联重渲 MainAreaContent。
  const botPagePanel = useViewStore((s) => (sessionsShown(main) ? s.botPagePanel : null))
  const terminalPlacement = useViewStore((s) => s.terminalPlacement)
  const boardPlacement = useViewStore((s) => s.boardPlacement)
  const resolvedPanel = useMemo(() => {
    void hostsStatus
    return resolveSplitSidePanel(
      {
        layout,
        projectPath: selected,
        sidePane,
        sideTabs,
        botPagePanel,
        terminalPlacement,
        boardPlacement,
        retainedSidePanel,
      },
      {
        projects,
        terminalAllowed: (path) => allowsTerminal(hostOfPath(path)),
        isBotMain: (panel) => useSessionsStore.getState().byId[panel]?.origin === 'bot_main',
        compact: compactPane,
        phone,
      },
    )
  }, [
    hostsStatus,
    layout,
    selected,
    sidePane,
    sideTabs,
    botPagePanel,
    terminalPlacement,
    boardPlacement,
    retainedSidePanel,
    projects,
    compactPane,
    phone,
  ])
  const panelView = resolvedPanel.pane.view
  const panelFolder = useSessionFolder(panelView.kind === 'session' ? panelView.sessionId : null)
  const repositories = useGitStore((s) => s.repositories)
  // Unarchived Bot main chats live in BotWorkbench: render it immediately and replace the route
  // in place so opening a bot_main session never flashes a standalone SessionView frame.
  const shownSessionId = main.kind === 'session' ? main.sessionId : null
  const botOfShown = useSessionsStore((s) => {
    if (!shownSessionId) return null
    const summary = s.byId[shownSessionId]
    return summary ? botOfChatSession(summary) : null
  })
  useEffect(() => {
    if (botOfShown && shownSessionId) {
      openBotChat(botOfShown, shownSessionId, null, { replace: true })
    }
  }, [botOfShown, shownSessionId])
  const taskFolder = useTasksStore((s) => {
    if (main.kind !== 'task') return null
    const task = s.summaries[main.taskId]
    return task ? (task.worktreePath ?? task.projectPath) : null
  })

  // Stable key of sidebar-visible multi-repo projects so summaries load once on discovery/change.
  const multiRepoSignature = useMemo(
    () =>
      activeProjects(projects)
        .filter((project) => needsRepositorySummaries(project))
        .map((project) => {
          const repos = (project.repositories ?? [])
            .filter((r) => r.git && !r.missing)
            .map((r) => r.path)
            .join(',')
          return `${project.path}\0${repos}`
        })
        .join('\n'),
    [projects],
  )

  useEffect(() => {
    if (!multiRepoSignature) return
    for (const line of multiRepoSignature.split('\n')) {
      const projectPath = line.slice(0, line.indexOf('\0'))
      if (projectPath) void loadProjectRepositories(projectPath).catch(() => {})
    }
  }, [multiRepoSignature])

  // Every shown project's active repository (and any worktree) keeps its git status live.
  // Non-selected sub-repositories are not watched to keep resource usage bounded.
  useEffect(() => {
    const rawPaths = [paths, worktrees].filter(Boolean).join('\n')
    const rawList = rawPaths ? [...new Set(rawPaths.split('\n'))] : []
    const places = startedFrom ? startedFrom.split('\n').map((line) => line.split('\0')) : []
    const worked = rawList.flatMap((folder): [string, string | undefined][] => {
      const owners = new Set(places.flatMap(([at, owner]) => (at === folder && owner) || []))
      return owners.size > 0 ? [...owners].map((owner) => [folder, owner]) : [[folder, undefined]]
    })
    const resolved: string[] = []
    for (const [folder, owner] of worked) {
      const project = findProjectForRepoPath(projects, folder, owner)
      if (!project || isSingleRootRepoProject(project) || !isProjectRepository(project)) {
        resolved.push(folder)
        continue
      }
      const active = resolveActiveRepository({
        project,
        summaries: repositories[project.path],
        sessionFolder: sameRepoPath(folder, project.path) ? focusedFolder : folder,
        selectedRepo: selectedRepos[project.path],
      })
      if (active) resolved.push(active)
    }
    if (leftIn) resolved.push(...leftIn.split('\n'))
    showProjects([...new Set(resolved)])
  }, [paths, worktrees, leftIn, startedFrom, projects, repositories, selectedRepos, focusedFolder])

  const page = useMemo(() => pageOf(main, botOfShown, taskFolder), [main, botOfShown, taskFolder])
  // Once sessions have shown, their split stays behind a page, so that the way back to one is as
  // short as from another session.
  const resting = page !== null
  const [opened, setOpened] = useState(!resting)
  if (!resting && !opened) setOpened(true)
  if (resting && !opened) return page

  // The side panel follows the focused pane, except in split view where an already-open side panel
  // stays open when focus moves to a pane without one. The area stays around the split even when
  // New session has No project or no added projects, so the side panel remains available and panes
  // do not remount as focus moves. Behind a page it has no panel, which ends what it showed.
  const panel = resting ? null : resolvedPanel.panel
  const focusedPanel = resting ? null : panelOf(focused, selected, projects)
  // A session's panel is its working folder's: its worktree's when it has one; null when New session has no project.
  const panelPath = resting ? null : panelFolder || paneProjectPath(panelView, selected, projects)
  const focusedPanelPath = resting
    ? null
    : focusedFolder || paneProjectPath(focused, selected, projects)
  return (
    <div className="relative h-full min-h-0">
      {page}
      <div {...asideBox(resting)} aria-hidden={resting || undefined}>
        <SplitRestingContext value={resting}>
          <SidePanelArea
            projectPath={panelPath}
            panel={panel}
            focusedProjectPath={focusedPanelPath}
            focusedPanel={focusedPanel}
          >
            <SplitView layout={layout} visiblePanes={visiblePanes} selected={selected} />
          </SidePanelArea>
        </SplitRestingContext>
      </div>
    </div>
  )
})

/** The page that shows instead of the split; null while sessions show. */
function pageOf(main: MainView, botOfShown: string | null, taskFolder: string | null): ReactNode {
  if (main.kind === 'overview') {
    return (
      <PageSheet>
        <PartBoundary>
          <OverviewOnceRead />
        </PartBoundary>
      </PageSheet>
    )
  }
  if (main.kind === 'usage') {
    return (
      <PageSheet>
        <PartBoundary>
          <UsagePage />
        </PartBoundary>
      </PageSheet>
    )
  }
  if (main.kind === 'routines') {
    return (
      <PageSheet>
        <PartBoundary>
          <RoutinesPage />
        </PartBoundary>
      </PageSheet>
    )
  }
  if (main.kind === 'routine') {
    return (
      <PageSheet>
        <PartBoundary>
          <RoutinePage
            key={
              main.routineId ??
              `new:${main.example ?? ''}:${main.duplicate?.sourceId ?? ''}:${main.botId ?? ''}:${main.projectPath ?? ''}`
            }
            routineId={main.routineId}
            example={main.example ?? null}
            duplicate={main.duplicate ?? null}
            botId={main.botId ?? null}
            projectPath={main.projectPath ?? null}
          />
        </PartBoundary>
      </PageSheet>
    )
  }
  if (main.kind === 'bot') {
    return (
      <PartBoundary fallback={<EmptySheet />}>
        <BotWorkbench key={main.botId} botId={main.botId} />
      </PartBoundary>
    )
  }
  if (main.kind === 'bot-edit') {
    // A Bot is managed in its dialog; an older history step naming one shows its page.
    if (main.botId !== null) {
      return (
        <PartBoundary fallback={<EmptySheet />}>
          <BotWorkbench key={main.botId} botId={main.botId} />
        </PartBoundary>
      )
    }
    return (
      <PageSheet>
        <PartBoundary>
          <NewBotPage
            key={newBotDraftKey(main.hostId ?? null, main)}
            example={main.example ?? null}
            prefill={main.prefill ?? null}
            hostId={main.hostId ?? null}
            groupName={main.groupName ?? null}
            connect={main.connect ?? null}
          />
        </PartBoundary>
      </PageSheet>
    )
  }
  if (main.kind === 'artifacts') {
    return (
      <PageSheet>
        <PartBoundary>
          <ArtifactsPage deleted={main.deleted === true} />
        </PartBoundary>
      </PageSheet>
    )
  }
  if (main.kind === 'artifact') {
    return (
      <PageSheet>
        <PartBoundary>
          <ArtifactViewer key={main.id} where="main" id={main.id} history={main.history === true} />
        </PartBoundary>
      </PageSheet>
    )
  }
  if (main.kind === 'marketplace') {
    return (
      <PageSheet>
        <PartBoundary>
          <MarketplacePage
            item={main.item ?? null}
            tab={main.tab ?? 'all'}
            subtab={main.subtab}
            hostId={main.hostId}
            from={main.from}
          />
        </PartBoundary>
      </PageSheet>
    )
  }
  if (main.kind === 'workflow-editor') {
    return (
      <PartBoundary fallback={<EmptySheet />}>
        <WorkflowEditorPage
          key={`${main.hostId ?? ''}:${main.workflowId ?? 'new'}`}
          workflowId={main.workflowId}
          hostId={main.hostId ?? null}
        />
      </PartBoundary>
    )
  }
  if (main.kind === 'remote-desktop-hub') {
    return (
      <PageSheet>
        <PartBoundary>
          <RemoteDesktopHub />
        </PartBoundary>
      </PageSheet>
    )
  }
  if (main.kind === 'remote-desktop') {
    return (
      <PageSheet>
        <PartBoundary>
          <RemoteDesktopPage
            key={main.hostId ?? 'self'}
            hostId={main.hostId}
            hostName={main.hostName}
          />
        </PartBoundary>
      </PageSheet>
    )
  }
  if (main.kind === 'plugin-page') {
    return (
      <PageSheet>
        <PartBoundary>
          <PluginPage
            hostId={main.hostId}
            pluginId={main.pluginId}
            viewId={main.viewId}
            params={main.params}
          />
        </PartBoundary>
      </PageSheet>
    )
  }
  if (main.kind === 'task') {
    // Keep SidePanelArea mounted around TaskPage even before taskFolder resolves so cold restores
    // and deep links never remount TaskPage when task summaries arrive.
    return (
      <SidePanelArea projectPath={taskFolder} panel={taskFolder ? taskPanel(main.taskId) : null}>
        <PartBoundary fallback={<EmptySheet />}>
          {/* view.ts omits `flow` for the timeline view, so only explicit `flow === true` shows the flowchart. */}
          <TaskPage
            key={main.taskId}
            taskId={main.taskId}
            flow={main.flow === true}
            opened={main}
          />
        </PartBoundary>
      </SidePanelArea>
    )
  }
  if (botOfShown) {
    return (
      <PartBoundary fallback={<EmptySheet />}>
        <BotWorkbench key={botOfShown} botId={botOfShown} />
      </PartBoundary>
    )
  }
  if (main.kind === 'launch') {
    return (
      <PageSheet>
        <LaunchState />
      </PageSheet>
    )
  }
  return null
}

/** Overview, which shows nothing of its lists before a launch has read them all. */
function OverviewOnceRead() {
  return useLaunchLists((s) => s.readingInbox) ? <OverviewLoading /> : <OverviewPage />
}

/** A page alone on the main area's sheet; SidePanelArea lays out the sheets beside its pane. */
function PageSheet({ children }: { children: ReactNode }) {
  return (
    <div data-kettu-region="sheet" className={cn('h-full', SHEET)}>
      {children}
    </div>
  )
}

/** Empty sheet placeholder that keeps the title row draggable while a lazy page loads. */
function EmptySheet() {
  return (
    <PageSheet>
      <div className="flex h-full flex-col">
        <TopBar>{null}</TopBar>
      </div>
    </PageSheet>
  )
}
