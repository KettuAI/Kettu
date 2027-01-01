import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react'
import {
  ArrowExpand01Icon,
  ArrowUp02Icon,
  CloudUploadIcon,
  DashboardSquare02Icon,
  GitCommitIcon,
  RefreshIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import { harnessOf, isAgentId } from '@shared/agents'
import {
  BOARD_SECTION_IDS,
  BOARD_STATUS_DEFAULT_LIMIT,
  STATUS_PRIORITY_TIER,
  type BoardSectionId,
} from '@shared/board'
import { changedFileCount } from '@shared/git'
import { isScheduledTask } from '@shared/scheduled-tasks'
import { arrange } from '@shared/theme-components/layout'
import type { BackgroundTaskView, ThreadEntry, ToolEntry } from '@shared/thread'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { toast } from '@renderer/components/ui/toast'
import { subagentRunning, useSubagentDigests } from '@renderer/features/session/subagent/progress'
import { useTitleMenu } from '@renderer/features/shell/pane-title'
import { PaneBody, PaneEmpty, PaneIcon } from '@renderer/features/shell/panel-button'
import { popOutKind, popOutTab } from '@renderer/features/shell/pop-out'
import { createShellResizeDeferrer } from '@renderer/features/shell/shell-resize'
import { SortableList } from '@renderer/features/sidebar/sortable-list'
import { useOutputs } from '@renderer/features/sidebar/use-outputs'
import { BoardLines } from '@renderer/features/slots/board-slot'
import { usePluginLines } from '@renderer/features/slots/slot-items'
import { useThemeComponent, useThemeLayout } from '@renderer/features/theme-components/hooks'
import { hostOfPath } from '@renderer/lib/host-paths'
import { sessionFolder } from '@renderer/lib/session-folder'
import { artifactListShown, artifactStanding, useArtifactsStore } from '@renderer/stores/artifacts'
import {
  beginBoardWidthDrag,
  clearBoardWidthPreview,
  dragBoardWidth,
  endBoardWidthDrag,
  isBoardWidthDragging,
  maxBoardWidthForStage,
  MIN_BOARD_WIDTH,
  onBoardWidthDragEnd,
  previewBoardWidth,
  resetBoardWidth,
  setBoardWidth,
  stepBoardWidth,
  type BoardStageTarget,
} from '@renderer/stores/board-width'
import {
  clearBoardFocusRequest,
  moveBoardSection,
  setBoardHistoryOpen,
  toggleBoardSection,
  useBoardStore,
} from '@renderer/stores/board'
import { resolveBoardGitContext } from '@renderer/stores/board-git'
import {
  BOARD_STALE_MS,
  hostGitOf,
  loadReference,
  refreshAllProjectRepositories,
  useGitStore,
  watchReference,
} from '@renderer/stores/git'
import { useProjectsStore } from '@renderer/stores/projects'
import { hostOfSession, useSessionsStore } from '@renderer/stores/sessions'
import { useThreadsStore } from '@renderer/stores/threads'
import { showRepositories } from '@renderer/stores/turn-repositories'
import { newSessionPanelPath } from '@renderer/stores/view'
import { openGitPane } from '@renderer/features/git/pane/open-pane'
import { branchName } from '@renderer/features/git/popover-keys'
import { runStep } from '@renderer/features/git/steps'
import { BOARD_NARROW, useNarrowerThan } from '@renderer/features/tab-window/title-room'
import { cn } from '@renderer/lib/utils'
import { ArtifactRow } from './artifact-row'
import { useTwoColumns } from './board-columns'
import {
  DRAWER_AUTO_PEEK_MS,
  DRAWER_SECTIONS,
  backgroundOrder,
  boardChildren,
  boardSubagents,
  detectDrawerAutoPeek,
  snapshotPartitions,
  subagentFailed,
  threadArtifacts,
  threadReferences,
  type BoardArtifact,
  type DrawerPartitionKeys,
  type DrawerPartitionSnapshot,
  type DrawerSectionId,
} from './board-model'
import { CommandLogsDialog } from './command-logs-dialog'
import { collectSessionCommandRuns } from './command-runs-model'
import { EndedAgent, EndedCommandRow, EndedTask } from './earlier'
import { computeOverlaySectionMaxHeights } from './floating-board-glide'
import { BoardGitAllCleanRow, BoardGitMultiRepoList, BoardGitSectionContent } from './git-section'
import { AgentLive, TaskLive } from './live-rows'
import { ProjectCard } from './project-card'
import { drawnCardHeights } from './drawn-card'
import { BoardSection } from './section-shell'
import { collectBoardStatus } from './status-model'
import { BoardStatusRow } from './status-section'
import './board.css'

const NO_ARTIFACTS: BoardArtifact[] = []
const NO_TASKS: BackgroundTaskView[] = []
const NO_REFS: string[] = []
const NO_TOOL_ENTRIES: ToolEntry[] = []
// Past this many live rows, those that do not wait for the user keep one line.
const ROOMY = 6
/** The rows of plugins that stand under Status; more of them wait in its drawer. */
const PLUGIN_ROWS = 4

/**
 * Keeps `+N` drawers closed by default and opens an expanded section's drawer for 5s when an item
 * moves from its active area into the folded drawer, skipping loading transitions, collapsed
 * sections, and manually toggled drawers while canceling cleanly if the user toggles it.
 */
function useDrawerAutoPeek(
  sessionId: string,
  keys: Record<DrawerSectionId, DrawerPartitionKeys>,
  options: {
    ready: Record<DrawerSectionId, boolean>
    sectionOpen: Record<DrawerSectionId, boolean>
    historyOpen: Partial<Record<BoardSectionId, boolean>> | undefined
  },
) {
  const { ready, sectionOpen, historyOpen } = options
  const [peekOpen, setPeekOpen] = useState<Partial<Record<DrawerSectionId, boolean>>>({})
  const prevRef = useRef<{
    sessionId: string
    map: Record<DrawerSectionId, DrawerPartitionSnapshot | null>
  } | null>(null)
  const timersRef = useRef<Partial<Record<DrawerSectionId, ReturnType<typeof setTimeout>>>>({})

  const partitionSig = DRAWER_SECTIONS.map(
    (id) =>
      `${id}:${keys[id].shown.join('\0')}=>${keys[id].folded.join('\0')}=>${(keys[id].peekableFolded ?? keys[id].folded).join('\0')}`,
  ).join('\n')
  const stateSig = DRAWER_SECTIONS.map(
    (id) =>
      `${ready[id] ? '1' : '0'}${sectionOpen[id] ? '1' : '0'}${
        historyOpen?.[id] === true ? 't' : historyOpen?.[id] === false ? 'f' : 'u'
      }`,
  ).join('|')

  useEffect(() => {
    return () => {
      for (const timer of Object.values(timersRef.current)) {
        if (timer) clearTimeout(timer)
      }
      timersRef.current = {}
    }
  }, [])

  useEffect(() => {
    if (!prevRef.current || prevRef.current.sessionId !== sessionId) {
      for (const id of DRAWER_SECTIONS) {
        const timer = timersRef.current[id]
        if (timer) clearTimeout(timer)
        delete timersRef.current[id]
      }
      prevRef.current = { sessionId, map: snapshotPartitions(keys, ready) }
      setPeekOpen((cur) => (Object.keys(cur).length === 0 ? cur : {}))
      return
    }

    const moved = detectDrawerAutoPeek(prevRef.current.map, keys, {
      ready,
      sectionOpen,
      historyOpen,
    })
    prevRef.current = { sessionId, map: snapshotPartitions(keys, ready) }

    for (const id of DRAWER_SECTIONS) {
      const shouldClear =
        !ready[id] ||
        !sectionOpen[id] ||
        historyOpen?.[id] !== undefined ||
        keys[id].folded.length === 0
      if (shouldClear && timersRef.current[id]) {
        clearTimeout(timersRef.current[id])
        delete timersRef.current[id]
        setPeekOpen((cur) => (cur[id] ? { ...cur, [id]: false } : cur))
      }
    }

    for (const id of moved) {
      const existing = timersRef.current[id]
      if (existing) clearTimeout(existing)
      setPeekOpen((cur) => (cur[id] ? cur : { ...cur, [id]: true }))
      timersRef.current[id] = setTimeout(() => {
        delete timersRef.current[id]
        setPeekOpen((cur) => (cur[id] ? { ...cur, [id]: false } : cur))
      }, DRAWER_AUTO_PEEK_MS)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- partitionSig and stateSig track all transition inputs
  }, [sessionId, partitionSig, stateSig])

  const clearPeek = useCallback((id: DrawerSectionId) => {
    const existing = timersRef.current[id]
    if (existing) {
      clearTimeout(existing)
      delete timersRef.current[id]
    }
    setPeekOpen((cur) => (cur[id] ? { ...cur, [id]: false } : cur))
  }, [])

  return { peekOpen, clearPeek }
}

export type BoardLayoutMode = 'side' | 'floating' | 'window'

/**
 * The session's Board content, shared identically across two shells:
 * - `'side'`: Pinned project card + flat divider-separated sections inside the side panel.
 * - `'floating'`: Transparent outer rail with independent elevated cards beside the thread.
 * - `'window'`: The same cards filling a window of the board's own, in two columns when it is wide.
 */
export function BoardContent({
  sessionId,
  projectPath = null,
  layout = 'side',
  overlay = false,
}: {
  sessionId: string
  projectPath?: string | null
  layout?: BoardLayoutMode
  overlay?: boolean
}) {
  const { t } = useTranslation('board')
  const summary = useSessionsStore((s) => s.byId[sessionId])
  // 按需细粒度订阅看板所需切片，避免流式文本 delta 触发整块 BoardContent 每帧重渲染。
  const tasks = useThreadsStore((s) => s.replicas[sessionId]?.state?.session.background ?? NO_TASKS)
  const written = useThreadsStore((s) => {
    const state = s.replicas[sessionId]?.state
    return state ? threadArtifacts(state) : NO_ARTIFACTS
  })
  const liveThreadRefs = useThreadsStore(
    useShallow((s) => {
      const state = s.replicas[sessionId]?.state
      return state ? threadReferences(state) : NO_REFS
    }),
  )
  const toolEntries = useThreadsStore(
    useShallow((s) => {
      const state = s.replicas[sessionId]?.state
      if (!state) return NO_TOOL_ENTRIES
      const tools: ToolEntry[] = []
      for (const id of state.order) {
        const entry = state.byId[id]
        if (entry?.kind === 'tool') tools.push(entry)
      }
      return tools.length > 0 ? tools : NO_TOOL_ENTRIES
    }),
  )
  const toolThreadSlice = useMemo(() => {
    if (toolEntries.length === 0) return null
    const order: string[] = []
    const byId: Record<string, ThreadEntry> = {}
    for (const entry of toolEntries) {
      order.push(entry.id)
      byId[entry.id] = entry
    }
    return { order, byId }
  }, [toolEntries])
  const children = useSessionsStore(useShallow((s) => boardChildren(s.byId, sessionId)))
  const [openLogRunId, setOpenLogRunId] = useState<string | null>(null)
  const artifacts = useArtifactsStore(
    useShallow((s) => written.filter((a) => artifactStanding(s, a.artifactId) === 'live')),
  )
  const outputs = useOutputs(summary)

  const ownOrder = useBoardStore((s) => s.sectionOrder)
  const cardLayout = useThemeLayout('board.card')
  // The theme's order holds until the user moves a section.
  const untouched = ownOrder.every((id, index) => id === BOARD_SECTION_IDS[index])
  const sectionOrder = untouched
    ? arrange(ownOrder, (id) => id, { order: cardLayout?.order })
    : ownOrder
  const hiddenSections = untouched ? cardLayout?.hide : undefined
  const sectionOpen = useBoardStore((s) => s.sectionOpen)
  const historyMap = useBoardStore((s) => s.historyOpen[sessionId])
  const focusRequest = useBoardStore((s) => s.focusRequest)

  const workFolder = summary
    ? sessionFolder(summary)
    : (projectPath ?? newSessionPanelPath(sessionId))
  const hostId = summary ? hostOfSession(summary) : workFolder ? hostOfPath(workFolder) : null
  const projects = useProjectsStore((s) => s.projects)
  const gitRepositories = useGitStore((s) => s.repositories)
  const gitStatusMap = useGitStore((s) => s.status)
  const gitCurrentPrMap = useGitStore((s) => s.currentPr)
  const gitSelectedRepoMap = useGitStore((s) => s.selectedRepo)
  const gitRunningMap = useGitStore((s) => s.running)
  const gitFailedMap = useGitStore((s) => s.failed)
  const boardGit = useMemo(
    () =>
      resolveBoardGitContext({
        summary,
        projectPath: workFolder,
        projects,
        repositories: gitRepositories,
        statusMap: gitStatusMap,
        currentPrMap: gitCurrentPrMap,
        selectedRepoMap: gitSelectedRepoMap,
        runningMap: gitRunningMap,
        failedMap: gitFailedMap,
      }),
    [
      summary,
      workFolder,
      projects,
      gitRepositories,
      gitStatusMap,
      gitCurrentPrMap,
      gitSelectedRepoMap,
      gitRunningMap,
      gitFailedMap,
    ],
  )
  const gitSummaryKey = boardGit.mode === 'none' ? null : boardGit.summaryKey
  const shouldLoadGitSummaries = boardGit.mode === 'none' ? false : boardGit.shouldLoadSummaries
  const reposLoading = useGitStore((s) =>
    gitSummaryKey ? !!s.repositoriesLoading[gitSummaryKey] : false,
  )
  const refreshingAllRepos = useGitStore((s) =>
    gitSummaryKey ? !!s.refreshingAllRepos[gitSummaryKey] : false,
  )
  const branchPr = boardGit.mode === 'none' ? null : boardGit.branchPr
  // 仅订阅当前会话所属主机的 Git 缓存，避免其他主机状态变动带动当前看板重渲染。
  const hostGit = useGitStore((s) => hostGitOf(s, hostId))

  useEffect(() => {
    if (gitSummaryKey && shouldLoadGitSummaries) return showRepositories(gitSummaryKey)
  }, [gitSummaryKey, shouldLoadGitSummaries])

  useEffect(() => {
    artifactListShown(true)
    return () => artifactListShown(false)
  }, [])

  const sectionRefs = useRef<Partial<Record<BoardSectionId, HTMLElement | null>>>({})
  const bodyContentRefs = useRef<Partial<Record<BoardSectionId, HTMLDivElement | null>>>({})
  const [overlayMaxHeights, setOverlayMaxHeights] = useState<
    Partial<Record<BoardSectionId, number>>
  >({})
  useEffect(() => {
    if (!focusRequest || focusRequest.sessionId !== sessionId) return
    const target = sectionRefs.current[focusRequest.section]
    const item = focusRequest.itemId
      ? target?.querySelector(`[data-board-item="${CSS.escape(focusRequest.itemId)}"]`)
      : null
    if (item) {
      item.scrollIntoView({ behavior: 'smooth', block: 'center' })
    } else if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    }
    clearBoardFocusRequest(focusRequest.seq)
  }, [focusRequest, sessionId])

  const subagents = useMemo(() => boardSubagents(children), [children])
  const idKey = subagents.map((child) => child.id).join(' ')
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the key stands for the ids
  const ids = useMemo(() => subagents.map((child) => child.id), [idKey])
  const digests = useSubagentDigests(ids)

  const liveAgents = useMemo(() => subagents.filter(subagentRunning), [subagents])
  const endedAgents = useMemo(
    () => subagents.filter((child) => !subagentRunning(child)),
    [subagents],
  )
  const orderedTasks = useMemo(() => backgroundOrder(tasks), [tasks])
  const liveTasks = useMemo(
    () => orderedTasks.filter((task) => task.status === 'running'),
    [orderedTasks],
  )
  const endedTasks = useMemo(
    () => orderedTasks.filter((task) => task.status !== 'running'),
    [orderedTasks],
  )
  const sessionHarness = summary && isAgentId(summary.agentId) ? harnessOf(summary.agentId) : null
  const projectFolder = workFolder ?? summary?.projectPath ?? ''
  const sessionCommandRuns = useMemo(
    () =>
      collectSessionCommandRuns({
        sessionId,
        backgroundTasks: orderedTasks,
        thread: toolThreadSlice,
        projectPath: projectFolder,
        harness: sessionHarness,
      }),
    [sessionId, orderedTasks, toolThreadSlice, projectFolder, sessionHarness],
  )
  const plainCommandRuns = useMemo(
    () => sessionCommandRuns.filter((run) => !run.isBackground),
    [sessionCommandRuns],
  )
  const openRunLogs = useCallback((runId: string) => {
    setOpenLogRunId(runId)
  }, [])
  const live = liveAgents.length + liveTasks.length
  const compact = live > ROOMY

  const plugged = usePluginLines('board.status', hostId, summary ? sessionId : null)
  const statusPartition = useMemo(
    () =>
      collectBoardStatus({
        summary,
        outputs,
        threadRefs: liveThreadRefs,
        branchPr,
        pullRequestByUrl: (url) => hostGit.pullRequests[hostGit.pullRequestAliases[url] ?? url],
        issueByUrl: (url) => hostGit.issues[url],
        stackByUrl: (url) => hostGit.stacks[url],
        limit: BOARD_STATUS_DEFAULT_LIMIT,
      }),
    [summary, outputs, liveThreadRefs, branchPr, hostGit],
  )

  // Hoist PR/issue/stack fetching and watching here so collapsed sections and folded "+N" drawers
  // stay up to date without mounting hidden BoardStatusRow DOM subtrees.
  const statusSyncSig = statusPartition.all
    .map(
      (entry) =>
        `${entry.reference.url}\0${entry.reference.kind}\0${entry.priorityTier === STATUS_PRIORITY_TIER.SETTLED ? '1' : '0'}`,
    )
    .join('\n')
  const loadedStatusRefs = useRef(new Map<string, string>())
  const watchedStatusRefs = useRef(new Map<string, () => void>())

  useEffect(() => {
    const loaded = loadedStatusRefs.current
    const watched = watchedStatusRefs.current
    const activeLoadKeys = new Set<string>()
    const activeWatchKeys = new Set<string>()
    const hostKey = hostId ?? ''

    for (const entry of statusPartition.all) {
      const { reference } = entry
      const settled = entry.priorityTier === STATUS_PRIORITY_TIER.SETTLED
      const loadKey = reference.url
      const loadSig = `${sessionId}\0${reference.kind}\0${settled ? '1' : '0'}\0${hostKey}`
      activeLoadKeys.add(loadKey)
      if (loaded.get(loadKey) !== loadSig) {
        loaded.set(loadKey, loadSig)
        loadReference(reference, !settled, hostId, BOARD_STALE_MS)
      }

      if (!settled) {
        const watchKey = `${hostKey}\0${reference.url}`
        activeWatchKeys.add(watchKey)
        if (!watched.has(watchKey)) {
          watched.set(watchKey, watchReference(reference.url, hostId, 'board'))
        }
      }
    }

    for (const key of [...loaded.keys()]) {
      if (!activeLoadKeys.has(key)) loaded.delete(key)
    }
    for (const [key, unwatch] of [...watched.entries()]) {
      if (!activeWatchKeys.has(key)) {
        watched.delete(key)
        unwatch()
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- statusSyncSig covers all reference urls, kinds, and settled flags
  }, [statusSyncSig, hostId, sessionId])

  useEffect(
    () => () => {
      loadedStatusRefs.current.clear()
      for (const unwatch of watchedStatusRefs.current.values()) unwatch()
      watchedStatusRefs.current.clear()
    },
    [],
  )

  const visibleArtifacts = artifacts.slice(0, BOARD_STATUS_DEFAULT_LIMIT)
  const foldedArtifacts = artifacts.slice(BOARD_STATUS_DEFAULT_LIMIT)

  const { peekOpen, clearPeek } = useDrawerAutoPeek(
    sessionId,
    {
      agents: {
        shown: liveAgents.map((child) => child.id),
        folded: endedAgents.map((child) => child.id),
      },
      terminals: {
        shown: liveTasks.map((task) => task.id),
        folded: endedTasks.map((task) => task.id),
      },
      status: {
        shown: statusPartition.visible.map((entry) => entry.key),
        folded: statusPartition.folded.map((entry) => entry.key),
        // 仅当可见条目真实进入 SETTLED（合并/关闭）才触发 5s 自动展开，避免超过 8 条上限被挤出时误展开。
        peekableFolded: statusPartition.folded
          .filter((entry) => entry.priorityTier === STATUS_PRIORITY_TIER.SETTLED)
          .map((entry) => entry.key),
      },
      artifacts: {
        shown: visibleArtifacts.map((artifact) => artifact.artifactId),
        folded: foldedArtifacts.map((artifact) => artifact.artifactId),
        // 产物仅按上限数量折叠，无归档状态迁移，不因新增条目挤出第 8 条而自动弹开。
        peekableFolded: [],
      },
    },
    {
      ready: {
        agents: true,
        terminals: true,
        status: summary !== undefined && outputs !== null,
        artifacts: true,
      },
      sectionOpen,
      historyOpen: historyMap,
    },
  )

  const isDrawerOpen = (section: DrawerSectionId): boolean =>
    historyMap?.[section] === true ||
    (historyMap?.[section] === undefined && sectionOpen[section] && peekOpen[section] === true)

  const toggleDrawer = (section: DrawerSectionId): void => {
    const currentlyOpen = isDrawerOpen(section)
    clearPeek(section)
    setBoardHistoryOpen(sessionId, section, !currentlyOpen)
  }

  /** 仅含历史/归档项时退化为单层折叠：默认安静收起，不污染全局 sectionOpen，并兼容 5s 自动窥视。 */
  const isSingleLayerOpen = (section: DrawerSectionId): boolean =>
    historyMap?.[section] === true ||
    (historyMap?.[section] === undefined && sectionOpen[section] && peekOpen[section] === true)

  const toggleSingleLayer = (section: DrawerSectionId): void => {
    const currentlyOpen = isSingleLayerOpen(section)
    clearPeek(section)
    setBoardHistoryOpen(sessionId, section, !currentlyOpen)
  }

  const failedFirst = <T,>(items: T[], failed: (item: T) => boolean) => [
    ...items.filter(failed),
    ...items.filter((item) => !failed(item)),
  ]

  const hasSectionContent: Record<BoardSectionId, boolean> = {
    git: boardGit.mode !== 'none',
    agents: subagents.length > 0,
    terminals: orderedTasks.length > 0 || plainCommandRuns.length > 0,
    status: statusPartition.all.length > 0 || plugged.lines.length > 0,
    artifacts: artifacts.length > 0,
  }

  const visibleSections = sectionOrder.filter(
    (id) => hasSectionContent[id] && !hiddenSections?.includes(id),
  )
  const empty = visibleSections.length === 0

  const place = layout === 'side' ? 'panel' : overlay ? 'over' : 'thread'
  const renderSection = (id: BoardSectionId, index: number): ReactNode => {
    const open = sectionOpen[id]
    const setSectionRef = (el: HTMLElement | null) => {
      sectionRefs.current[id] = el
    }
    const setBodyContentRef = (el: HTMLDivElement | null) => {
      bodyContentRefs.current[id] = el
    }
    const overlayMaxHeight =
      layout === 'floating' && overlay ? (overlayMaxHeights[id] ?? null) : null

    if (id === 'git' && boardGit.mode === 'single') {
      const gitStatus = boardGit.status
      const gitRunning = gitRunningMap[gitStatus.projectPath] ?? null
      const dirtyCount = changedFileCount(gitStatus.changes)
      const ahead = gitStatus.upstream?.ahead ?? gitStatus.base?.ahead ?? 0
      const behind = gitStatus.upstream?.behind ?? gitStatus.base?.behind ?? 0
      const unpublished = !gitStatus.upstream && !gitStatus.head.detached && !!gitStatus.head.oid
      const rollupParts: ReactNode[] = [branchName(gitStatus)]
      if (unpublished) {
        rollupParts.push(
          <span key="unpub" className="kb-git-unpub" title={t('git.unpublished')}>
            <PaneIcon icon={CloudUploadIcon} size={12} />
          </span>,
        )
      } else {
        if (ahead > 0) rollupParts.push(t('git.ahead', { count: ahead }))
        if (behind > 0) rollupParts.push(t('git.behind', { count: behind }))
      }
      if (dirtyCount > 0) {
        rollupParts.push(t('git.rollupChanges', { count: dirtyCount }))
      } else if (!unpublished && ahead === 0 && behind === 0) {
        rollupParts.push(t('git.rollupClean'))
      }
      const gitDot =
        gitStatus.changes.conflicted > 0 || gitStatus.operation || behind > 0
          ? 'live'
          : gitRunning || dirtyCount > 0 || ahead > 0
            ? 'green'
            : null
      const fetching = gitRunning?.kind === 'fetch'
      return (
        <BoardSection
          key={id}
          id={id}
          index={index}
          title={t('sections.git')}
          open={open}
          onToggleOpen={() => toggleBoardSection(id)}
          rollup={joinRollup(rollupParts)}
          rollupDot={gitDot}
          headerAction={
            <span className="kb-sec-header-actions">
              {gitStatus.remote && (
                <button
                  type="button"
                  className="kb-git-fetch"
                  title={fetching ? t('git.fetching') : t('git.fetch')}
                  aria-label={fetching ? t('git.fetching') : t('git.fetch')}
                  disabled={gitRunning !== null}
                  onClick={() => void runStep(gitStatus.projectPath, { kind: 'fetch' })}
                >
                  <PaneIcon
                    icon={RefreshIcon}
                    size={13}
                    spin={fetching ? 'animate-spin' : undefined}
                  />
                </button>
              )}
              <button
                type="button"
                className="kb-sec-header-action"
                title={t('git.historyHint')}
                aria-label={t('git.historyHint')}
                onClick={() =>
                  openGitPane(gitStatus.projectPath, {
                    tab: 'history',
                    panel: sessionId,
                    repoRoot: gitStatus.repo?.root,
                  })
                }
              >
                <PaneIcon icon={GitCommitIcon} size={11} />
                <span>{t('git.history')}</span>
              </button>
            </span>
          }
          sectionRef={setSectionRef}
          overlayMaxHeight={overlayMaxHeight}
          bodyContentRef={setBodyContentRef}
          sortableDisabled={visibleSections.length <= 1}
          place={place}
        >
          <BoardGitSectionContent
            sessionId={sessionId}
            summary={summary}
            status={gitStatus}
            branchPr={boardGit.branchPr}
          />
        </BoardSection>
      )
    }

    if (id === 'git' && boardGit.mode === 'multi') {
      const repoTotal = boardGit.allRepos.length
      const rollupParts: ReactNode[] = []
      if (boardGit.dirtyRepoCount > 0 && boardGit.totalChanges > 0) {
        rollupParts.push(
          t('git.multiRollupDirty', {
            changed: boardGit.dirtyRepoCount,
            total: repoTotal,
            count: boardGit.totalChanges,
          }),
        )
      } else if (boardGit.totalAhead > 0 || boardGit.totalBehind > 0) {
        rollupParts.push(
          t('git.multiRollupCount', {
            changed: boardGit.changedRepos.length,
            total: repoTotal,
          }),
        )
        if (boardGit.totalAhead > 0) {
          rollupParts.push(t('git.ahead', { count: boardGit.totalAhead }))
        }
        if (boardGit.totalBehind > 0) {
          rollupParts.push(t('git.behind', { count: boardGit.totalBehind }))
        }
      } else if (boardGit.changedRepos.length > 0) {
        rollupParts.push(
          t('git.multiRollupAttention', {
            changed: boardGit.changedRepos.length,
            total: repoTotal,
          }),
        )
      } else {
        rollupParts.push(t('git.multiRollupClean', { count: repoTotal }))
      }

      const gitDot =
        boardGit.totalConflicts > 0 ||
        boardGit.hasOperation ||
        boardGit.hasFailure ||
        boardGit.totalBehind > 0
          ? 'live'
          : refreshingAllRepos ||
              boardGit.anyRunning ||
              boardGit.totalChanges > 0 ||
              boardGit.totalAhead > 0
            ? 'green'
            : null

      const refreshHint = refreshingAllRepos
        ? t('git.refreshingAllHint', { count: repoTotal })
        : t('git.refreshAllHint', { count: repoTotal })

      const handleRefreshAll = (): void => {
        if (refreshingAllRepos) return
        const roots = boardGit.allRepos.map((repo) => repo.root)
        void refreshAllProjectRepositories(boardGit.summaryKey, roots).then((result) => {
          if (result.total === 0) return
          if (result.failed > 0) {
            toast(
              t('git.refreshedAllFailed', { total: result.total, count: result.failed }),
              undefined,
              { tone: 'warning' },
            )
            return
          }
          if (result.behindRepos > 0) {
            toast(
              t('git.refreshedAllBehind', { total: result.total, count: result.behindRepos }),
              undefined,
              { tone: 'info' },
            )
            return
          }
          toast(t('git.refreshedAll', { count: result.total }), undefined, { tone: 'info' })
        })
      }

      const cleanOpen = historyMap?.git === true
      const cleanList =
        boardGit.cleanRepos.length > 0 ? (
          <BoardGitMultiRepoList
            repos={boardGit.cleanRepos}
            variant="clean"
            summaryKey={boardGit.summaryKey}
            isTaskWorktree={boardGit.isTaskWorktree}
            sessionId={sessionId}
          />
        ) : undefined

      return (
        <BoardSection
          key={id}
          id={id}
          index={index}
          title={t('sections.git')}
          open={open}
          onToggleOpen={() => toggleBoardSection(id)}
          rollup={joinRollup(rollupParts)}
          rollupDot={gitDot}
          remainingCount={boardGit.cleanRepos.length}
          moreLabel={t('git.cleanReposMore')}
          drawerOpen={cleanOpen}
          onToggleDrawer={() => setBoardHistoryOpen(sessionId, 'git', !cleanOpen)}
          drawerContent={cleanList}
          headerAction={
            <Tooltip>
              <TooltipTrigger render={<span className="inline-flex" />}>
                <button
                  type="button"
                  className="kb-sec-header-action kb-git-refresh-all"
                  aria-label={refreshHint}
                  aria-busy={refreshingAllRepos || undefined}
                  disabled={refreshingAllRepos}
                  onClick={handleRefreshAll}
                >
                  <PaneIcon
                    icon={RefreshIcon}
                    size={11}
                    spin={refreshingAllRepos ? 'animate-spin' : undefined}
                  />
                  <span>{refreshingAllRepos ? t('git.refreshingAll') : t('git.refreshAll')}</span>
                </button>
              </TooltipTrigger>
              <TooltipContent side="left">{refreshHint}</TooltipContent>
            </Tooltip>
          }
          sectionRef={setSectionRef}
          overlayMaxHeight={overlayMaxHeight}
          bodyContentRef={setBodyContentRef}
          sortableDisabled={visibleSections.length <= 1}
          place={place}
        >
          {boardGit.changedRepos.length > 0 ? (
            <BoardGitMultiRepoList
              repos={boardGit.changedRepos}
              variant="changed"
              summaryKey={boardGit.summaryKey}
              isTaskWorktree={boardGit.isTaskWorktree}
              sessionId={sessionId}
            />
          ) : (
            <BoardGitAllCleanRow
              count={repoTotal}
              loading={reposLoading && !boardGit.hasLoadedStatus}
            />
          )}
        </BoardSection>
      )
    }

    if (id === 'agents') {
      const waitingCount = liveAgents.filter(
        (child) => child.status === 'awaiting_permission',
      ).length
      const runningCount = liveAgents.length - waitingCount
      const failedEnded = endedAgents.filter(subagentFailed).length
      const singleLayer = liveAgents.length === 0 && endedAgents.length > 0
      const drawerOpen = isDrawerOpen(id)
      const rollupParts: ReactNode[] = []
      if (waitingCount > 0) {
        rollupParts.push(
          <span key="wait" className="kb-rollup--warn">
            {t('section.rollupNeeds', { count: waitingCount })}
          </span>,
        )
      }
      if (runningCount > 0) {
        rollupParts.push(t('section.rollupRunning', { count: runningCount }))
      }
      if (rollupParts.length === 0 && endedAgents.length > 0) {
        rollupParts.push(t('section.rollupEnded', { count: endedAgents.length }))
      }
      const endedList =
        endedAgents.length > 0 ? (
          <div className="kb-ended">
            {failedFirst(endedAgents, subagentFailed).map((child) => (
              <EndedAgent key={child.id} child={child} digest={digests[child.id]?.digest ?? null} />
            ))}
          </div>
        ) : undefined
      return (
        <BoardSection
          key={id}
          id={id}
          index={index}
          title={t('sections.agents')}
          open={singleLayer ? isSingleLayerOpen(id) : open}
          onToggleOpen={() => (singleLayer ? toggleSingleLayer(id) : toggleBoardSection(id))}
          rollup={joinRollup(rollupParts)}
          rollupDot={
            waitingCount > 0
              ? 'live'
              : runningCount > 0
                ? 'green'
                : failedEnded > 0
                  ? 'danger'
                  : null
          }
          remainingCount={singleLayer ? 0 : endedAgents.length}
          remainingHasFailure={singleLayer ? false : failedEnded > 0}
          moreLabel={t('section.moreEnded')}
          drawerOpen={singleLayer ? false : drawerOpen}
          onToggleDrawer={singleLayer ? undefined : () => toggleDrawer(id)}
          sectionRef={setSectionRef}
          overlayMaxHeight={overlayMaxHeight}
          bodyContentRef={setBodyContentRef}
          sortableDisabled={visibleSections.length <= 1}
          place={place}
          drawerContent={singleLayer ? undefined : endedList}
        >
          {singleLayer
            ? endedList
            : liveAgents.map((child) => (
                <AgentLive
                  key={child.id}
                  child={child}
                  digest={digests[child.id]?.digest ?? null}
                  compact={compact}
                />
              ))}
        </BoardSection>
      )
    }

    if (id === 'terminals') {
      const hasBackground = orderedTasks.length > 0
      const failedEnded = hasBackground
        ? endedTasks.filter((task) => task.status === 'failed').length
        : plainCommandRuns.filter((run) => run.status === 'failed').length
      const singleLayer =
        liveTasks.length === 0 && (endedTasks.length > 0 || plainCommandRuns.length > 0)
      const drawerOpen = isDrawerOpen(id)
      const executingTasks = liveTasks.filter((task) => !isScheduledTask(task))
      const scheduledTasks = liveTasks.filter(isScheduledTask)
      const rollupParts: ReactNode[] = []
      if (executingTasks.length > 0) {
        rollupParts.push(t('section.rollupRunning', { count: executingTasks.length }))
      }
      if (scheduledTasks.length > 0) {
        rollupParts.push(t('section.rollupScheduled', { count: scheduledTasks.length }))
      }
      if (rollupParts.length === 0) {
        rollupParts.push(
          t('section.rollupEnded', {
            count: hasBackground ? endedTasks.length : plainCommandRuns.length,
          }),
        )
      }
      const endedList =
        endedTasks.length > 0 ? (
          <div className="kb-ended">
            {failedFirst(endedTasks, (task) => task.status === 'failed').map((task) => (
              <EndedTask key={task.id} sessionId={sessionId} task={task} onOpenLogs={openRunLogs} />
            ))}
          </div>
        ) : !hasBackground && plainCommandRuns.length > 0 ? (
          <div className="kb-ended">
            {failedFirst(plainCommandRuns, (run) => run.status === 'failed').map((run) => (
              <EndedCommandRow key={run.id} run={run} onOpenLogs={openRunLogs} />
            ))}
          </div>
        ) : undefined
      return (
        <BoardSection
          key={id}
          id={id}
          index={index}
          title={t('sections.terminals')}
          open={singleLayer ? isSingleLayerOpen(id) : open}
          onToggleOpen={() => (singleLayer ? toggleSingleLayer(id) : toggleBoardSection(id))}
          rollup={joinRollup(rollupParts)}
          rollupDot={executingTasks.length > 0 ? 'green' : failedEnded > 0 ? 'danger' : null}
          remainingCount={singleLayer ? 0 : endedTasks.length}
          remainingHasFailure={singleLayer ? false : failedEnded > 0}
          moreLabel={t('section.moreEnded')}
          drawerOpen={singleLayer ? false : drawerOpen}
          onToggleDrawer={singleLayer ? undefined : () => toggleDrawer(id)}
          headerAction={
            sessionCommandRuns.length > 0 ? (
              <button
                type="button"
                className="kb-sec-header-action"
                title={t('actions.logsHint')}
                aria-label={t('actions.logsHint')}
                onClick={() => {
                  const firstId = sessionCommandRuns[0]?.id
                  if (firstId) setOpenLogRunId(firstId)
                }}
              >
                <PaneIcon icon={ArrowExpand01Icon} size={11} />
                <span>{t('actions.logs')}</span>
              </button>
            ) : undefined
          }
          sectionRef={setSectionRef}
          overlayMaxHeight={overlayMaxHeight}
          bodyContentRef={setBodyContentRef}
          sortableDisabled={visibleSections.length <= 1}
          place={place}
          drawerContent={singleLayer ? undefined : endedList}
        >
          {singleLayer
            ? endedList
            : liveTasks.map((task) => (
                <TaskLive
                  key={task.id}
                  sessionId={sessionId}
                  task={task}
                  compact={compact}
                  onOpenLogs={openRunLogs}
                />
              ))}
        </BoardSection>
      )
    }

    if (id === 'status') {
      const { visible, folded, liveCount, attentionCount, backlogCount, settledCount } =
        statusPartition
      const pluginRows = plugged.lines.slice(0, PLUGIN_ROWS)
      const moreRows = plugged.lines.slice(PLUGIN_ROWS)
      const singleLayer = visible.length === 0 && folded.length > 0 && pluginRows.length === 0
      const drawerOpen = isDrawerOpen(id)
      const foldedFailure =
        statusPartition.foldedHasAttention ||
        moreRows.some(({ item, error }) => error !== null || item?.tone === 'danger')
      const rollupParts: ReactNode[] = []
      if (liveCount > 0) rollupParts.push(t('section.rollupLive', { count: liveCount }))
      if (attentionCount > 0) {
        rollupParts.push(
          <span key="att" className="kb-rollup--warn">
            {t('section.rollupAttention', { count: attentionCount })}
          </span>,
        )
      }
      if (backlogCount > 0) rollupParts.push(t('section.rollupBacklog', { count: backlogCount }))
      if (rollupParts.length === 0 && settledCount > 0) {
        rollupParts.push(t('section.rollupSettled', { count: settledCount }))
      }
      const foldedList =
        folded.length > 0 || moreRows.length > 0 ? (
          <>
            {folded.map((entry) => (
              <BoardStatusRow key={entry.key} sessionId={sessionId} hostId={hostId} entry={entry} />
            ))}
            <BoardLines lines={moreRows} />
          </>
        ) : undefined
      return (
        <BoardSection
          key={id}
          id={id}
          index={index}
          title={t('sections.status')}
          open={singleLayer ? isSingleLayerOpen(id) : open}
          onToggleOpen={() => (singleLayer ? toggleSingleLayer(id) : toggleBoardSection(id))}
          rollup={joinRollup(rollupParts)}
          rollupDot={
            attentionCount > 0 ? 'live' : liveCount > 0 ? 'green' : foldedFailure ? 'danger' : null
          }
          remainingCount={singleLayer ? 0 : folded.length + moreRows.length}
          remainingHasFailure={singleLayer ? false : foldedFailure}
          moreLabel={t(moreRows.length > 0 ? 'section.more' : 'section.moreArchived')}
          drawerOpen={singleLayer ? false : drawerOpen}
          onToggleDrawer={singleLayer ? undefined : () => toggleDrawer(id)}
          sectionRef={setSectionRef}
          overlayMaxHeight={overlayMaxHeight}
          bodyContentRef={setBodyContentRef}
          sortableDisabled={visibleSections.length <= 1}
          place={place}
          drawerContent={singleLayer ? undefined : foldedList}
        >
          {singleLayer ? (
            foldedList
          ) : (
            <>
              {visible.map((entry) => (
                <BoardStatusRow
                  key={entry.key}
                  sessionId={sessionId}
                  hostId={hostId}
                  entry={entry}
                />
              ))}
              <BoardLines lines={pluginRows} />
            </>
          )}
        </BoardSection>
      )
    }

    const singleArtifacts = visibleArtifacts.length === 0 && foldedArtifacts.length > 0
    const drawerOpen = isDrawerOpen('artifacts')
    const foldedArtifactList =
      foldedArtifacts.length > 0 ? (
        <>
          {foldedArtifacts.map((artifact) => (
            <ArtifactRow
              key={artifact.artifactId}
              sessionId={sessionId}
              entryId={artifact.entryId}
              artifactId={artifact.artifactId}
            />
          ))}
        </>
      ) : undefined
    return (
      <BoardSection
        key={id}
        id={id}
        index={index}
        title={t('sections.artifacts')}
        open={singleArtifacts ? isSingleLayerOpen('artifacts') : open}
        onToggleOpen={() =>
          singleArtifacts ? toggleSingleLayer('artifacts') : toggleBoardSection(id)
        }
        rollup={t('section.rollupArtifacts', { count: artifacts.length })}
        remainingCount={singleArtifacts ? 0 : foldedArtifacts.length}
        moreLabel={t('section.moreArtifacts')}
        drawerOpen={singleArtifacts ? false : drawerOpen}
        onToggleDrawer={singleArtifacts ? undefined : () => toggleDrawer('artifacts')}
        sectionRef={setSectionRef}
        overlayMaxHeight={overlayMaxHeight}
        bodyContentRef={setBodyContentRef}
        sortableDisabled={visibleSections.length <= 1}
        place={place}
        drawerContent={singleArtifacts ? undefined : foldedArtifactList}
      >
        {singleArtifacts
          ? foldedArtifactList
          : visibleArtifacts.map((artifact) => (
              <ArtifactRow
                key={artifact.artifactId}
                sessionId={sessionId}
                entryId={artifact.entryId}
                artifactId={artifact.artifactId}
              />
            ))}
      </BoardSection>
    )
  }

  const handleMove = (from: number, to: number) => {
    const movedId = visibleSections[from]
    const targetId = visibleSections[to]
    if (!movedId || !targetId) return
    const fullFrom = sectionOrder.indexOf(movedId)
    const fullTo = sectionOrder.indexOf(targetId)
    if (fullFrom >= 0 && fullTo >= 0) moveBoardSection(fullFrom, fullTo, sectionOrder)
  }

  useTitleMenu(() =>
    visibleSections.length < 2
      ? []
      : [
          {
            label: t('section.toFront'),
            icon: ArrowUp02Icon,
            divider: true,
            submenu: visibleSections.slice(1).map((id, at) => ({
              label: t(`sections.${id}`),
              onSelect: () => handleMove(at + 1, 0),
            })),
          },
        ],
  )

  const railRef = useRef<HTMLElement>(null)
  const floatScrollRef = useRef<HTMLDivElement>(null)
  const floatStackRef = useRef<HTMLDivElement>(null)
  const [floatScrollState, setFloatScrollState] = useState({ overflow: false, hasMoreBelow: false })

  const syncFloatScrollState = useCallback(() => {
    const el = floatScrollRef.current
    if (!el) return
    const overflow = el.scrollHeight - el.clientHeight > 2
    const hasMoreBelow = overflow && el.scrollHeight - el.clientHeight - el.scrollTop > 12
    setFloatScrollState((prev) =>
      prev.overflow === overflow && prev.hasMoreBelow === hasMoreBelow
        ? prev
        : { overflow, hasMoreBelow },
    )
  }, [])

  const visibleSectionsKey = visibleSections.join(',')
  const twoColumns = !useNarrowerThan(BOARD_NARROW) && layout === 'window'
  useTwoColumns(floatStackRef, twoColumns && !empty, visibleSectionsKey)
  const cardsDrawn = useThemeComponent('board.card') !== null
  const overlayLayoutSig = visibleSections
    .map(
      (id) =>
        `${id}:${sectionOpen[id] ? 1 : 0}:${historyMap?.[id] === true ? 1 : 0}:${
          id !== 'git' && peekOpen[id] === true ? 1 : 0
        }`,
    )
    .concat(cardsDrawn ? 'drawn' : 'own')
    .join('|')

  const syncOverlaySectionHeights = useCallback(() => {
    if (layout !== 'floating' || !overlay || visibleSections.length === 0) {
      setOverlayMaxHeights((prev) => (Object.keys(prev).length === 0 ? prev : {}))
      return
    }
    const railEl = railRef.current
    const stackEl = floatStackRef.current
    if (!railEl || !stackEl) return

    const stageEl = railEl.closest<HTMLElement>('.ks-session-stage')
    const composerEl = stageEl?.querySelector<HTMLElement>('.ks-composer-gutter') ?? null
    const composerRaw = stageEl ? getComputedStyle(stageEl).getPropertyValue('--kb-composer-h') : ''
    const parsedComposerH = Number.parseFloat(composerRaw)
    const composerH = Number.isFinite(parsedComposerH)
      ? parsedComposerH
      : (composerEl?.offsetHeight ?? 0)
    const targetMax = stageEl && stageEl.clientHeight > 0 ? stageEl.clientHeight - composerH : 0
    const computedMax = Number.parseFloat(getComputedStyle(railEl).maxHeight)
    const maxRailHeight =
      targetMax > 0 ? targetMax : Number.isFinite(computedMax) && computedMax > 0 ? computedMax : 0
    if (!Number.isFinite(maxRailHeight) || maxRailHeight <= 0) {
      setOverlayMaxHeights((prev) => (Object.keys(prev).length === 0 ? prev : {}))
      return
    }

    const stackStyle = getComputedStyle(stackEl)
    const stackPadY =
      (Number.parseFloat(stackStyle.paddingTop) || 0) +
      (Number.parseFloat(stackStyle.paddingBottom) || 0)
    const stackGap = Number.parseFloat(stackStyle.rowGap || stackStyle.gap) || 10
    const projectEl = stackEl.querySelector<HTMLElement>(':scope > .kb-project-card')
    const projectHeight = projectEl ? projectEl.offsetHeight + stackGap : 0
    const sectionsEl = stackEl.querySelector<HTMLElement>(':scope > .kb-float-sections')
    const sectionsGap = sectionsEl
      ? Number.parseFloat(getComputedStyle(sectionsEl).rowGap || '10') || 10
      : 10
    const totalSectionsGap = Math.max(0, visibleSections.length - 1) * sectionsGap
    const budgetPx = Math.floor(maxRailHeight - stackPadY - projectHeight - totalSectionsGap)

    // 读取各分区不受限高影响的真实自然高度，避免 ResizeObserver 产生振荡。
    const naturalHeights = visibleSections.map((id) => {
      const sec = sectionRefs.current[id]
      if (!sec) return 0
      if (sec.dataset.kc) return drawnCardHeights(sec, bodyContentRefs.current[id]).natural
      if (sec.dataset.open === 'false') return Math.ceil(sec.offsetHeight)
      const secStyle = getComputedStyle(sec)
      const secPadY =
        (Number.parseFloat(secStyle.paddingTop) || 0) +
        (Number.parseFloat(secStyle.paddingBottom) || 0)
      const topEl = sec.querySelector<HTMLElement>(':scope > .kb-sec-top')
      const bodyEl = sec.querySelector<HTMLElement>('.kb-sec-body')
      const bodyContentEl = bodyContentRefs.current[id]
      const bodyStyle = bodyEl ? getComputedStyle(bodyEl) : null
      const bodyPadY = bodyStyle
        ? (Number.parseFloat(bodyStyle.paddingTop) || 0) +
          (Number.parseFloat(bodyStyle.paddingBottom) || 0)
        : 0
      const contentH = bodyContentEl ? bodyContentEl.scrollHeight : bodyEl ? bodyEl.scrollHeight : 0
      return Math.ceil(secPadY + (topEl?.offsetHeight ?? 0) + bodyPadY + contentH)
    })

    const caps = computeOverlaySectionMaxHeights(budgetPx, naturalHeights)
    const next: Partial<Record<BoardSectionId, number>> = {}
    visibleSections.forEach((id, idx) => {
      const cap = caps[idx]
      if (cap == null) return
      const sec = sectionRefs.current[id]
      // A card a theme draws scrolls in its body, whatever is around it.
      next[id] = sec?.dataset.kc
        ? Math.max(0, cap - drawnCardHeights(sec, bodyContentRefs.current[id]).around)
        : cap
    })

    setOverlayMaxHeights((prev) => {
      const prevKeys = Object.keys(prev) as BoardSectionId[]
      const nextKeys = Object.keys(next) as BoardSectionId[]
      if (prevKeys.length === nextKeys.length && nextKeys.every((k) => prev[k] === next[k])) {
        return prev
      }
      return next
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- visibleSectionsKey tracks visibleSections ordering and membership
  }, [layout, overlay, visibleSectionsKey])

  useLayoutEffect(() => {
    if (layout !== 'floating') return
    const scrollEl = floatScrollRef.current
    const stackEl = floatStackRef.current
    const railEl = railRef.current
    if (!scrollEl || !stackEl) return
    syncOverlaySectionHeights()
    syncFloatScrollState()
    if (typeof ResizeObserver === 'undefined') return
    const onResize = () => {
      syncOverlaySectionHeights()
      syncFloatScrollState()
    }
    const resizeDefer = createShellResizeDeferrer(scrollEl, onResize)
    const observer = new ResizeObserver(() => {
      if (resizeDefer.defer()) return
      onResize()
    })
    observer.observe(scrollEl)
    observer.observe(stackEl)
    if (railEl) {
      observer.observe(railEl)
      const stageEl = railEl.closest<HTMLElement>('.ks-session-stage')
      if (stageEl) {
        observer.observe(stageEl)
        const composerEl = stageEl.querySelector<HTMLElement>('.ks-composer-gutter')
        if (composerEl) observer.observe(composerEl)
      }
    }
    const projectEl = stackEl.querySelector<HTMLElement>(':scope > .kb-project-card')
    if (projectEl) observer.observe(projectEl)
    for (const id of visibleSections) {
      const contentEl = bodyContentRefs.current[id]
      if (contentEl) observer.observe(contentEl)
    }
    return () => {
      resizeDefer.dispose()
      observer.disconnect()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- visibleSectionsKey and overlayLayoutSig track section nodes and open state
  }, [
    layout,
    overlay,
    visibleSectionsKey,
    overlayLayoutSig,
    syncOverlaySectionHeights,
    syncFloatScrollState,
  ])

  const logsDialog =
    openLogRunId !== null ? (
      <CommandLogsDialog
        sessionId={sessionId}
        runs={sessionCommandRuns}
        openRunId={openLogRunId}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setOpenLogRunId(null)
        }}
        onSelectRun={setOpenLogRunId}
      />
    ) : null

  if (layout === 'floating') {
    const hasProjectCard = Boolean(summary || workFolder)
    if (summary?.origin === 'bot_main') return null
    if (!hasProjectCard && empty) return plugged.readers
    return (
      <>
        {plugged.readers}
        <aside
          ref={railRef}
          data-kettu-pane="board"
          className="kb-floating-rail"
          aria-label={t('title')}
          data-overflow-scroll={floatScrollState.overflow ? 'true' : undefined}
          data-has-more-below={floatScrollState.hasMoreBelow ? 'true' : undefined}
        >
          <FloatingBoardWidthGrip />
          <div ref={floatScrollRef} className="kb-floating-scroll" onScroll={syncFloatScrollState}>
            <div ref={floatStackRef} className="kb-float-stack">
              {hasProjectCard && (
                <ProjectCard
                  sessionId={sessionId}
                  summary={summary}
                  projectPath={workFolder}
                  onPopOut={
                    popOutKind({ panel: sessionId, projectPath: workFolder }, 'board', '')
                      ? () => popOutTab({ panel: sessionId, projectPath: workFolder }, 'board', '')
                      : undefined
                  }
                />
              )}
              {!empty && (
                <SortableList className="kb-float-sections" onMove={handleMove}>
                  {visibleSections.map((id, index) => renderSection(id, index))}
                </SortableList>
              )}
            </div>
          </div>
        </aside>
        {logsDialog}
      </>
    )
  }

  if (layout === 'window') {
    return (
      <>
        {plugged.readers}
        <PaneBody className="kb-floating-rail kb-window" aria-label={t('title')}>
          <div className="kb-floating-scroll">
            <div ref={floatStackRef} className="kb-float-stack">
              {(summary || workFolder) && (
                <ProjectCard sessionId={sessionId} summary={summary} projectPath={workFolder} />
              )}
              {empty ? (
                <PaneEmpty
                  icon={<PaneIcon icon={DashboardSquare02Icon} size={20} />}
                  title={t('empty.title')}
                  text={t('empty.text')}
                />
              ) : (
                <SortableList
                  columns={twoColumns}
                  className={cn('kb-float-sections', twoColumns && 'kb-two-columns')}
                  onMove={handleMove}
                >
                  {visibleSections.map((id, index) => renderSection(id, index))}
                </SortableList>
              )}
            </div>
          </div>
        </PaneBody>
        {logsDialog}
      </>
    )
  }

  return (
    <>
      {plugged.readers}
      <PaneBody className="kb-pane" aria-label={t('title')}>
        {(summary || workFolder) && (
          <ProjectCard sessionId={sessionId} summary={summary} projectPath={workFolder} />
        )}
        <div className="kb-body">
          {empty ? (
            <PaneEmpty
              icon={<PaneIcon icon={DashboardSquare02Icon} size={20} />}
              title={t('empty.title')}
              text={t('empty.text')}
            />
          ) : (
            <div className="kb-scroll">
              <SortableList onMove={handleMove}>
                {visibleSections.map((id, index) => renderSection(id, index))}
              </SortableList>
            </div>
          )}
        </div>
      </PaneBody>
      {logsDialog}
    </>
  )
}

/** Side-panel lazy entrypoint preserved for `SidePanelArea` and `board-pane.test.ts`. */
export default function BoardPane({
  sessionId,
  projectPath = null,
}: {
  sessionId: string
  projectPath?: string | null
}) {
  return <BoardContent sessionId={sessionId} projectPath={projectPath} layout="side" />
}

/** The board in a window of its own. */
export function BoardWindowPane({
  sessionId,
  projectPath,
}: {
  sessionId: string
  projectPath: string | null
}) {
  return <BoardContent sessionId={sessionId} projectPath={projectPath} layout="window" />
}

/** Independent multi-card rail mounted beside or over the thread when `boardPlacement === 'floating'`. */
export function FloatingBoardRail({
  sessionId,
  projectPath = null,
  overlay = false,
}: {
  sessionId: string
  projectPath?: string | null
  overlay?: boolean
}) {
  return (
    <BoardContent
      sessionId={sessionId}
      projectPath={projectPath}
      layout="floating"
      overlay={overlay}
    />
  )
}

function queryBoardStageTargets(): BoardStageTarget[] {
  return Array.from(
    document.querySelectorAll<HTMLElement>(
      '.ks-session-stage[data-floating-board="true"], .ks-session-stage[data-board-glide="true"]',
    ),
  ).map((element) => ({
    element,
    overlay: element.dataset.boardOverlay === 'true',
  }))
}

/** Vertical resize grip along the left edge of the floating board cards. */
function FloatingBoardWidthGrip() {
  const { t } = useTranslation('board')
  const gripRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{
    x: number
    startWidth: number
    stageWidth: number
    overlay: boolean
    touchedStages: Set<HTMLElement>
    last: number | null
  } | null>(null)
  const [dragging, setDragging] = useState(false)
  const [bounds, setBounds] = useState<{ now: number; min: number; max: number } | null>(null)

  const measure = useCallback(() => {
    const grip = gripRef.current
    const rail = grip?.closest<HTMLElement>('.kb-floating-rail')
    const stage = grip?.closest<HTMLElement>('.ks-session-stage')
    if (!rail || !stage) return null
    const overlay = stage.dataset.boardOverlay === 'true'
    const stageWidth = stage.clientWidth
    const max = maxBoardWidthForStage(stageWidth, overlay)
    const min = Math.min(MIN_BOARD_WIDTH, max)
    const now = Math.round(rail.getBoundingClientRect().width)
    return { now, min, max, stageWidth, overlay }
  }, [])

  useLayoutEffect(() => {
    const grip = gripRef.current
    const rail = grip?.closest<HTMLElement>('.kb-floating-rail')
    const stage = grip?.closest<HTMLElement>('.ks-session-stage')
    if (!rail || !stage) return
    const update = () => {
      const next = measure()
      if (!next) return
      setBounds((current) =>
        current && current.now === next.now && current.min === next.min && current.max === next.max
          ? current
          : { now: next.now, min: next.min, max: next.max },
      )
    }
    update()
    let deferredByDrag = false
    const unsubscribeDragEnd = onBoardWidthDragEnd(() => {
      if (!deferredByDrag) return
      deferredByDrag = false
      update()
    })
    if (typeof ResizeObserver === 'undefined') {
      return () => {
        unsubscribeDragEnd()
      }
    }
    const resizeDefer = createShellResizeDeferrer(stage, update)
    const observer = new ResizeObserver(() => {
      if (isBoardWidthDragging()) {
        deferredByDrag = true
        return
      }
      if (resizeDefer.defer()) return
      update()
    })
    observer.observe(rail)
    observer.observe(stage)
    return () => {
      unsubscribeDragEnd()
      resizeDefer.dispose()
      observer.disconnect()
    }
  }, [measure])

  const setStageResizing = (active: boolean) => {
    const stage = gripRef.current?.closest<HTMLElement>('.ks-session-stage')
    if (!stage) return
    if (active) stage.dataset.boardResizing = 'true'
    else delete stage.dataset.boardResizing
  }

  useEffect(
    () => () => {
      const current = dragRef.current
      if (current) {
        dragRef.current = null
        if (current.last !== null) {
          setBoardWidth(current.last)
        }
        clearBoardWidthPreview(
          Array.from(current.touchedStages, (element) => ({ element, overlay: false })),
        )
        endBoardWidthDrag()
      }
      setStageResizing(false)
    },
    [],
  )

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    const metrics = measure()
    if (!metrics) return
    event.preventDefault()
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    const touchedStages = new Set(queryBoardStageTargets().map((target) => target.element))
    dragRef.current = {
      x: event.clientX,
      startWidth: metrics.now,
      stageWidth: metrics.stageWidth,
      overlay: metrics.overlay,
      touchedStages,
      last: null,
    }
    beginBoardWidthDrag()
    setDragging(true)
    setStageResizing(true)
  }

  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const current = dragRef.current
    if (!current) return
    event.nativeEvent.stopPropagation()
    const next = dragBoardWidth(
      current.startWidth,
      current.stageWidth,
      current.overlay,
      event.clientX - current.x,
    )
    if (next === current.last) return
    current.last = next
    const stages = queryBoardStageTargets()
    for (const target of stages) current.touchedStages.add(target.element)
    previewBoardWidth(stages, next)
    event.currentTarget.setAttribute('aria-valuenow', String(next))
  }

  const endDrag = () => {
    const current = dragRef.current
    if (!current) return
    dragRef.current = null
    if (current.last !== null) {
      setBoardWidth(current.last)
    }
    clearBoardWidthPreview(
      Array.from(current.touchedStages, (element) => ({ element, overlay: false })),
    )
    endBoardWidthDrag()
    setDragging(false)
    setStageResizing(false)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const metrics = measure()
    if (!metrics) return
    const next = stepBoardWidth(
      metrics.now,
      metrics.stageWidth,
      metrics.overlay,
      event.key,
      event.shiftKey,
    )
    if (next === undefined) return
    event.preventDefault()
    if (next === null) {
      resetBoardWidth()
      return
    }
    setBoardWidth(next)
  }

  return (
    <div
      ref={gripRef}
      role="separator"
      aria-orientation="vertical"
      aria-label={t('width.label')}
      title={t('width.hint')}
      aria-valuenow={bounds?.now}
      aria-valuemin={bounds?.min}
      aria-valuemax={bounds?.max}
      tabIndex={0}
      className="kb-rail-resizer"
      data-dragging={dragging || undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onDoubleClick={resetBoardWidth}
      onKeyDown={onKeyDown}
    />
  )
}

function joinRollup(parts: ReactNode[]): ReactNode {
  if (parts.length === 0) return null
  return parts.map((part, index) => (
    <span key={index} className="kb-rollup-part">
      {index > 0 && ' · '}
      {part}
    </span>
  ))
}
