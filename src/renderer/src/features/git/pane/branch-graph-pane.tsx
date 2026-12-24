import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react'
import {
  ArrowReloadHorizontalIcon,
  ArrowRight01Icon,
  Book02Icon,
  Cancel01Icon,
  GitBranchIcon,
  GitCommitIcon,
  GitCompareIcon,
  GitForkIcon,
  LinkSquare02Icon,
  Tag01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  GIT_GRAPH_DEFAULT_LIMIT,
  remoteCommitUrl,
  remoteHostOf,
  type BranchGraphCommit,
  type BranchGraphPage,
  type BranchGraphRef,
  type ChangedFile,
  type GitStatus,
} from '@shared/git'
import { Button } from '@renderer/components/ui/button'
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from '@renderer/components/ui/resizable'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Spinner } from '@renderer/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '@renderer/components/ui/tooltip'
import { ChangeBadge } from '@renderer/features/files/change-badge'
import { Diff } from '@renderer/features/session/markdown'
import {
  LinkSessionContext,
  sessionLinkProps,
  useLinkSessionId,
} from '@renderer/features/session/open-link'
import { Glyph } from '@renderer/features/shell/glyph'
import {
  PaneBody,
  PaneContext,
  PaneEmpty,
  PaneIcon,
  PanelButton,
} from '@renderer/features/shell/panel-button'
import { fullTime, longAgo } from '@renderer/lib/format'
import { errorMessage, host } from '@renderer/lib/host'
import { useClock } from '@renderer/lib/use-now'
import { cn } from '@renderer/lib/utils'
import { openFile } from '@renderer/stores/files'
import { refreshGitProject, useGitStore } from '@renderer/stores/git'
import {
  findProjectForRepoPath,
  isSingleRootRepoProject,
  repoPathBasename,
  resolveActiveRepository,
  sameRepoPath,
} from '@renderer/stores/project-repos'
import { useProjectsStore } from '@renderer/stores/projects'
import { panelSession } from '@renderer/stores/view'
import {
  appendBranchGraphLayout,
  BRANCH_GRAPH_LANE_COUNT,
  createEmptyBranchGraphLayout,
  laneColorSlot,
  laneColorVar,
  type BranchGraphLayoutState,
  type BranchGraphRowLayout,
  type GraphLaneLine,
} from '../branch-graph-layout'
import { CommitAuthorAvatar } from '../commit-author-avatar-view'
import { CopyButton } from '../copy-button'
import { openChangeDiff, repoFileInProject } from '../open-change-diff'
import { useIsShownDiff } from '../shown-diff'
import { ErrorRow, LineCounts } from '../rows'
import { projectRelative } from '../sync'
import { useCommit, useCommitFileDiff } from '../use-git-data'
import { prepareInlineDiff, toggleExpandedPath } from './inline-diff-model'
import { rowGlide, virtualGaps } from '@renderer/lib/row-glide'
import { uiScale, useUiScale } from '@renderer/lib/ui-scale'

const COMMITS_GLIDE = rowGlide('[data-graph-commit]', '[data-selected]', virtualGaps)
const FILES_GLIDE = rowGlide('[data-graph-file]', '[data-expanded], [aria-current]')

const BASE_ROW_HEIGHT = 36
const LIST_PADDING_Y = 4
const DEFAULT_VIEWPORT_HEIGHT = 540
const OVERSCAN_ROWS = 16
const WINDOW_HYSTERESIS_ROWS = 4
const LOAD_MORE_THRESHOLD_PX = 240
// Larger follow-up pages cut git log roundtrips in half when scrolling deep histories (<= max 200).
const LOAD_MORE_LIMIT = 160
const LANE_SPACING = 14
const GRAPH_PAD_X = 10
const MAX_INLINE_REFS = 3
const BASE_CONTINUATION_HEIGHT = 24
const KEPT = { fromPanel: true }

interface VirtualRange {
  start: number
  end: number
}

const EMPTY_RANGE: VirtualRange = { start: 0, end: 0 }

interface GraphState {
  projectPath: string
  commits: BranchGraphCommit[]
  commitsByOid: Map<string, BranchGraphCommit>
  layout: BranchGraphLayoutState
  rowLayoutByOid: Map<string, BranchGraphRowLayout>
  headOid: string | null
  currentBranch: string | null
  detached: boolean
  hasMore: boolean
  nextSkip: number
  loaded: boolean
  loading: boolean
  loadingMore: boolean
  error: string | null
  loadMoreError: string | null
}

function emptyGraphState(projectPath: string): GraphState {
  return {
    projectPath,
    commits: [],
    commitsByOid: new Map(),
    layout: createEmptyBranchGraphLayout(),
    rowLayoutByOid: new Map(),
    headOid: null,
    currentBranch: null,
    detached: false,
    hasMore: false,
    nextSkip: 0,
    loaded: false,
    loading: true,
    loadingMore: false,
    error: null,
    loadMoreError: null,
  }
}

function buildInitialGraphState(projectPath: string, page: BranchGraphPage): GraphState {
  const commitsByOid = new Map<string, BranchGraphCommit>()
  const commits: BranchGraphCommit[] = []
  for (const commit of page.commits) {
    if (commitsByOid.has(commit.oid)) continue
    commitsByOid.set(commit.oid, commit)
    commits.push(commit)
  }
  const layout = appendBranchGraphLayout(createEmptyBranchGraphLayout(), commits)
  const rowLayoutByOid = new Map<string, BranchGraphRowLayout>()
  for (const row of layout.rows) {
    rowLayoutByOid.set(row.oid, row)
  }
  return {
    projectPath,
    commits,
    commitsByOid,
    layout,
    rowLayoutByOid,
    headOid: page.headOid,
    currentBranch: page.currentBranch,
    detached: page.detached,
    hasMore: page.hasMore,
    nextSkip: page.nextSkip,
    loaded: true,
    loading: false,
    loadingMore: false,
    error: null,
    loadMoreError: null,
  }
}

function appendGraphPage(prev: GraphState, page: BranchGraphPage): GraphState {
  const added: BranchGraphCommit[] = []
  const seenInPage = new Set<string>()
  for (const commit of page.commits) {
    if (prev.commitsByOid.has(commit.oid) || seenInPage.has(commit.oid)) continue
    seenInPage.add(commit.oid)
    added.push(commit)
  }

  if (added.length === 0) {
    return {
      ...prev,
      headOid: page.headOid,
      currentBranch: page.currentBranch,
      detached: page.detached,
      hasMore: page.hasMore,
      nextSkip: page.nextSkip,
      loadingMore: false,
      loadMoreError: null,
    }
  }

  const prevRowCount = prev.layout.rows.length
  const nextCommits = prev.commits.concat(added)
  const nextCommitsByOid = new Map(prev.commitsByOid)
  for (const commit of added) {
    nextCommitsByOid.set(commit.oid, commit)
  }

  const nextLayout = appendBranchGraphLayout(prev.layout, added)
  const nextRowLayoutByOid = new Map(prev.rowLayoutByOid)
  for (let i = prevRowCount; i < nextLayout.rows.length; i++) {
    const row = nextLayout.rows[i]!
    nextRowLayoutByOid.set(row.oid, row)
  }

  return {
    ...prev,
    commits: nextCommits,
    commitsByOid: nextCommitsByOid,
    layout: nextLayout,
    rowLayoutByOid: nextRowLayoutByOid,
    headOid: page.headOid,
    currentBranch: page.currentBranch,
    detached: page.detached,
    hasMore: page.hasMore,
    nextSkip: page.nextSkip,
    loadingMore: false,
    loadMoreError: null,
  }
}

function computeVirtualRange(
  scrollTop: number,
  viewportHeight: number,
  totalRows: number,
): VirtualRange {
  if (totalRows <= 0) return EMPTY_RANGE
  const rowHeight = BASE_ROW_HEIGHT * uiScale()
  const effectiveHeight = Math.max(rowHeight, viewportHeight)
  const visibleStart = Math.max(0, Math.floor((scrollTop - LIST_PADDING_Y) / rowHeight))
  const visibleEnd = Math.min(
    totalRows,
    Math.ceil((scrollTop + effectiveHeight - LIST_PADDING_Y) / rowHeight),
  )
  return {
    start: Math.max(0, visibleStart - OVERSCAN_ROWS),
    end: Math.min(totalRows, visibleEnd + OVERSCAN_ROWS),
  }
}

function shouldUpdateVirtualRange(
  current: VirtualRange,
  scrollTop: number,
  viewportHeight: number,
  totalRows: number,
): boolean {
  if (totalRows <= 0) return current.start !== 0 || current.end !== 0
  if (current.end > totalRows || current.start >= current.end) return true
  const rowHeight = BASE_ROW_HEIGHT * uiScale()
  const effectiveHeight = Math.max(rowHeight, viewportHeight)
  const visibleStart = Math.max(0, Math.floor((scrollTop - LIST_PADDING_Y) / rowHeight))
  const visibleEnd = Math.min(
    totalRows,
    Math.ceil((scrollTop + effectiveHeight - LIST_PADDING_Y) / rowHeight),
  )
  const needEarlier = current.start > 0 && visibleStart < current.start + WINDOW_HYSTERESIS_ROWS
  const needLater = current.end < totalRows && visibleEnd > current.end - WINDOW_HYSTERESIS_ROWS
  const maxDesiredSpan = Math.ceil(effectiveHeight / rowHeight) + OVERSCAN_ROWS * 3
  const tooWide = current.end - current.start > maxDesiredSpan
  return needEarlier || needLater || tooWide
}

function xOf(col: number): number {
  return GRAPH_PAD_X + col * LANE_SPACING
}

function edgePath(fromCol: number, toCol: number, y1: number, y2: number): string {
  const x1 = xOf(fromCol)
  const x2 = xOf(toCol)
  if (fromCol === toCol) return `M ${x1} ${y1} L ${x2} ${y2}`
  const dy = y2 - y1
  return `M ${x1} ${y1} C ${x1} ${y1 + dy * 0.65}, ${x2} ${y1 + dy * 0.35}, ${x2} ${y2}`
}

/**
 * Dedicated read-only Branch Graph tab: displays commit history, branch forks and merges, current
 * branch and ref badges, on-demand pagination for long histories, and commit + diff details on click.
 */
export default function BranchGraphPane({
  panel,
  projectPath: panelProjectPath,
}: {
  panel: string
  projectPath: string
}) {
  const { t } = useTranslation('git')
  const sessionId = panelSession(panel)
  const ownerProject = useProjectsStore((s) => findProjectForRepoPath(s.projects, panelProjectPath))
  const ownerPath = ownerProject?.path ?? null
  const summaries = useGitStore((s) => (ownerPath ? s.repositories[ownerPath] : undefined))
  const selectedRepo = useGitStore((s) => (ownerPath ? s.selectedRepo[ownerPath] : undefined))
  const paneGraphRepo = useGitStore((s) => s.paneGraphRepo[panel])
  const multiOrNonRoot = !!ownerProject && !isSingleRootRepoProject(ownerProject)
  const projectPath = useMemo(() => {
    if (!multiOrNonRoot || !ownerProject) return panelProjectPath
    return (
      resolveActiveRepository({
        project: ownerProject,
        summaries,
        sessionFolder: panelProjectPath,
        selectedRepo: paneGraphRepo ?? selectedRepo,
      }) ?? panelProjectPath
    )
  }, [multiOrNonRoot, ownerProject, panelProjectPath, summaries, paneGraphRepo, selectedRepo])
  const showRepoBadge = multiOrNonRoot && !sameRepoPath(projectPath, panelProjectPath)
  const repoBadgeName = useMemo(() => {
    if (!showRepoBadge) return null
    const entry = ownerProject?.repositories?.find((r) => sameRepoPath(r.path, projectPath))
    return entry?.name || repoPathBasename(projectPath)
  }, [showRepoBadge, ownerProject, projectPath])
  const notRepo = useGitStore((s) => {
    const st = s.status[projectPath]
    return st !== undefined && st.repo === null
  })
  const statusHeadBranch = useGitStore((s) => s.status[projectPath]?.head.branch ?? null)
  const [graph, setGraph] = useState<GraphState>(() => emptyGraphState(projectPath))
  const [selectedState, setSelectedState] = useState<{
    projectPath: string
    oid: string | null
  }>(() => ({ projectPath, oid: null }))
  const [reloadTick, setReloadTick] = useState(0)
  const requestSeq = useRef(0)
  const loadingMoreRef = useRef(false)
  const scrollToIndexRef = useRef<((index: number) => void) | null>(null)

  // Keep git status current when opening the graph tab so GitHub links and full diff tabs work.
  useEffect(() => {
    refreshGitProject(projectPath)
  }, [projectPath])

  // Load the first page whenever the project changes or the user triggers a refresh.
  useEffect(() => {
    if (notRepo) return
    const seq = ++requestSeq.current
    loadingMoreRef.current = false
    let live = true

    host('git.graph', { projectPath, limit: GIT_GRAPH_DEFAULT_LIMIT, skip: 0 }).then(
      (page) => {
        if (!live || requestSeq.current !== seq) return
        setGraph(buildInitialGraphState(projectPath, page))
      },
      (error: unknown) => {
        if (!live || requestSeq.current !== seq) return
        const message = errorMessage(error)
        setGraph((prev) =>
          prev.projectPath === projectPath
            ? { ...prev, loaded: true, loading: false, loadingMore: false, error: message }
            : {
                ...emptyGraphState(projectPath),
                loaded: true,
                loading: false,
                error: message,
              },
        )
      },
    )

    return () => {
      live = false
    }
  }, [projectPath, notRepo, reloadTick])

  const activeGraph = useMemo(
    () => (graph.projectPath === projectPath ? graph : emptyGraphState(projectPath)),
    [graph, projectPath],
  )
  const selectedOid = selectedState.projectPath === projectPath ? selectedState.oid : null

  const selectCommit = useCallback(
    (oid: string | null) => {
      setSelectedState((prev) =>
        prev.projectPath === projectPath && prev.oid === oid ? prev : { projectPath, oid },
      )
    },
    [projectPath],
  )

  const clearSelection = useCallback(() => {
    selectCommit(null)
  }, [selectCommit])

  const handleRefresh = useCallback(() => {
    loadingMoreRef.current = false
    setGraph((prev) =>
      prev.projectPath === projectPath
        ? { ...prev, loading: true, error: null, loadMoreError: null }
        : emptyGraphState(projectPath),
    )
    setReloadTick((n) => n + 1)
    refreshGitProject(projectPath)
  }, [projectPath])

  const loadMore = useCallback(() => {
    if (
      loadingMoreRef.current ||
      activeGraph.loading ||
      !activeGraph.hasMore ||
      activeGraph.projectPath !== projectPath
    ) {
      return
    }
    const seq = requestSeq.current
    const skip = activeGraph.nextSkip
    loadingMoreRef.current = true
    setGraph((prev) =>
      prev.projectPath === projectPath ? { ...prev, loadingMore: true, loadMoreError: null } : prev,
    )

    host('git.graph', { projectPath, limit: LOAD_MORE_LIMIT, skip }).then(
      (page) => {
        if (requestSeq.current !== seq) return
        loadingMoreRef.current = false
        setGraph((prev) => (prev.projectPath === projectPath ? appendGraphPage(prev, page) : prev))
      },
      (error: unknown) => {
        if (requestSeq.current !== seq) return
        loadingMoreRef.current = false
        setGraph((prev) =>
          prev.projectPath === projectPath
            ? { ...prev, loadingMore: false, loadMoreError: errorMessage(error) }
            : prev,
        )
      },
    )
  }, [
    activeGraph.hasMore,
    activeGraph.loading,
    activeGraph.nextSkip,
    activeGraph.projectPath,
    projectPath,
  ])

  const graphWidth = Math.max(
    24,
    GRAPH_PAD_X * 2 + Math.max(0, activeGraph.layout.maxLanes - 1) * LANE_SPACING,
  )
  const selectedCommit = selectedOid ? (activeGraph.commitsByOid.get(selectedOid) ?? null) : null
  const selectedRowLayout = selectedCommit
    ? (activeGraph.rowLayoutByOid.get(selectedCommit.oid) ?? null)
    : null

  const jumpToCommit = useCallback(
    (oid: string) => {
      const rowLayout = activeGraph.rowLayoutByOid.get(oid)
      if (!rowLayout) return
      selectCommit(oid)
      scrollToIndexRef.current?.(rowLayout.row)
    },
    [activeGraph.rowLayoutByOid, selectCommit],
  )

  const headerBranchLabel = activeGraph.currentBranch
    ? activeGraph.currentBranch
    : activeGraph.detached && activeGraph.headOid
      ? `${t('popover.detached')} · ${activeGraph.headOid.slice(0, 7)}`
      : statusHeadBranch

  const countLabel = activeGraph.loaded
    ? activeGraph.hasMore
      ? t('graph.loadedMoreCount', { count: activeGraph.commits.length })
      : t('graph.loadedCount', { count: activeGraph.commits.length })
    : null

  return (
    <LinkSessionContext value={sessionId}>
      <PaneBody data-git-graph-pane={projectPath}>
        {notRepo ? (
          <div className="kp-body">
            <PaneEmpty
              icon={<PaneIcon icon={GitCompareIcon} size={20} />}
              title={t('pane.notRepoTitle')}
              text={t('pane.notRepoText')}
            />
          </div>
        ) : (
          <>
            <PaneContext
              tools={
                <PanelButton
                  label={t('graph.refresh')}
                  disabled={activeGraph.loading}
                  onClick={handleRefresh}
                >
                  <PaneIcon
                    icon={ArrowReloadHorizontalIcon}
                    size={14}
                    spin={activeGraph.loading ? 'animate-spin' : undefined}
                  />
                </PanelButton>
              }
            >
              {repoBadgeName && (
                <span className="inline-flex h-5.5 max-w-36 min-w-0 items-center gap-1 rounded-full bg-subtle px-2 text-caption font-medium text-secondary">
                  <Glyph icon={Book02Icon} size={11} className="shrink-0 text-tertiary" />
                  <span className="min-w-0 truncate">{repoBadgeName}</span>
                </span>
              )}
              {headerBranchLabel ? (
                <span className="inline-flex h-5.5 max-w-52 min-w-0 items-center gap-1 rounded-full bg-(--primary-from) px-2 text-caption font-medium text-(--primary-foreground)">
                  <Glyph
                    icon={activeGraph.detached ? GitCommitIcon : GitBranchIcon}
                    size={12}
                    className="shrink-0"
                  />
                  <span className="min-w-0 truncate">{headerBranchLabel}</span>
                </span>
              ) : (
                <span className="inline-flex items-center gap-1.5 text-control font-medium text-primary">
                  <Glyph icon={GitForkIcon} size={14} className="text-tertiary" />
                  <span>{t('graph.title')}</span>
                </span>
              )}
              {countLabel && (
                <span className="shrink-0 text-caption text-tertiary tabular">{countLabel}</span>
              )}
              <span className="ml-1 shrink-0 rounded-full bg-subtle px-1.75 py-0.5 text-caption text-tertiary">
                {t('graph.readOnly')}
              </span>
            </PaneContext>

            {activeGraph.loading && activeGraph.commits.length === 0 ? (
              <GraphLoading />
            ) : activeGraph.error && activeGraph.commits.length === 0 ? (
              <div className="kp-body">
                <PaneEmpty
                  icon={<PaneIcon icon={GitForkIcon} size={20} />}
                  title={t('graph.loadFailed')}
                  text={activeGraph.error.split('\n')[0]}
                >
                  <Button variant="outline" size="xs" onClick={handleRefresh} className="mt-3">
                    {t('pane.changes.retry')}
                  </Button>
                </PaneEmpty>
              </div>
            ) : activeGraph.commits.length === 0 ? (
              <div className="kp-body">
                <PaneEmpty
                  icon={<PaneIcon icon={GitForkIcon} size={20} />}
                  title={t('graph.emptyTitle')}
                  text={t('graph.emptyText')}
                />
              </div>
            ) : (
              <ResizablePanelGroup orientation="vertical" className="min-h-0 flex-1">
                <ResizablePanel id="branch-graph-list" minSize="25%">
                  <div className="flex h-full min-h-0 flex-col">
                    {activeGraph.error && (
                      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-subtle bg-danger-tint px-3 py-1.5 text-small text-danger">
                        <span className="min-w-0 truncate" title={activeGraph.error}>
                          {activeGraph.error.split('\n')[0]}
                        </span>
                        <Button
                          variant="quiet"
                          size="xs"
                          onClick={handleRefresh}
                          className="shrink-0"
                        >
                          {t('pane.changes.retry')}
                        </Button>
                      </div>
                    )}
                    <BranchGraphList
                      projectPath={projectPath}
                      commits={activeGraph.commits}
                      rows={activeGraph.layout.rows}
                      openLanes={activeGraph.layout.openLanes}
                      rowLayoutByOid={activeGraph.rowLayoutByOid}
                      graphWidth={graphWidth}
                      headOid={activeGraph.headOid}
                      selectedOid={selectedCommit?.oid ?? null}
                      hasMore={activeGraph.hasMore}
                      loadingMore={activeGraph.loadingMore}
                      loadMoreError={activeGraph.loadMoreError}
                      scrollToIndexRef={scrollToIndexRef}
                      onSelectCommit={selectCommit}
                      onLoadMore={loadMore}
                    />
                  </div>
                </ResizablePanel>
                {selectedCommit && (
                  <>
                    <ResizableHandle className="h-(--hairline) bg-border-subtle" />
                    <ResizablePanel id="branch-graph-detail" defaultSize="48%" minSize="25%">
                      <CommitInspector
                        key={selectedCommit.oid}
                        projectPath={projectPath}
                        panelProjectPath={
                          sameRepoPath(projectPath, panelProjectPath) ? undefined : panelProjectPath
                        }
                        commit={selectedCommit}
                        laneColor={
                          selectedRowLayout
                            ? laneColorVar(selectedRowLayout.color)
                            : laneColorVar(0)
                        }
                        loadedOids={activeGraph.commitsByOid}
                        onSelectParent={jumpToCommit}
                        onClose={clearSelection}
                      />
                    </ResizablePanel>
                  </>
                )}
              </ResizablePanelGroup>
            )}
          </>
        )}
      </PaneBody>
    </LinkSessionContext>
  )
}

const BranchGraphList = memo(function BranchGraphList({
  projectPath,
  commits,
  rows,
  openLanes,
  rowLayoutByOid,
  graphWidth,
  headOid,
  selectedOid,
  hasMore,
  loadingMore,
  loadMoreError,
  scrollToIndexRef,
  onSelectCommit,
  onLoadMore,
}: {
  projectPath: string
  commits: readonly BranchGraphCommit[]
  rows: readonly BranchGraphRowLayout[]
  openLanes: readonly GraphLaneLine[]
  rowLayoutByOid: ReadonlyMap<string, BranchGraphRowLayout>
  graphWidth: number
  headOid: string | null
  selectedOid: string | null
  hasMore: boolean
  loadingMore: boolean
  loadMoreError: string | null
  scrollToIndexRef: RefObject<((index: number) => void) | null>
  onSelectCommit: (oid: string | null) => void
  onLoadMore: () => void
}) {
  const { t, i18n } = useTranslation('git')
  const language = i18n.language
  const rowHeight = BASE_ROW_HEIGHT * useUiScale()
  const listRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => COMMITS_GLIDE(listRef.current), [])
  const sentinelRef = useRef<HTMLDivElement>(null)
  const rowRefs = useRef(new Map<string, HTMLButtonElement>())
  const viewportHeightRef = useRef(DEFAULT_VIEWPORT_HEIGHT)
  const pendingFocusOidRef = useRef<string | null>(null)
  const scrollRafRef = useRef<number | null>(null)
  const [range, setRange] = useState<VirtualRange>(() =>
    computeVirtualRange(0, DEFAULT_VIEWPORT_HEIGHT, commits.length),
  )

  const latestRef = useRef({
    totalRows: commits.length,
    hasMore,
    loadingMore,
    loadMoreError,
    onLoadMore,
  })
  useLayoutEffect(() => {
    latestRef.current = {
      totalRows: commits.length,
      hasMore,
      loadingMore,
      loadMoreError,
      onLoadMore,
    }
  }, [commits.length, hasMore, loadingMore, loadMoreError, onLoadMore])

  const syncVirtualRange = useCallback(
    (
      scrollTop: number,
      viewportHeight: number,
      options?: { force?: boolean; totalRows?: number; ensureIndex?: number },
    ) => {
      const totalRows = options?.totalRows ?? latestRef.current.totalRows
      const force = options?.force ?? false
      const ensureIndex = options?.ensureIndex
      setRange((current) => {
        const mustMount =
          ensureIndex !== undefined && (ensureIndex < current.start || ensureIndex >= current.end)
        if (
          !force &&
          !mustMount &&
          !shouldUpdateVirtualRange(current, scrollTop, viewportHeight, totalRows)
        ) {
          return current
        }
        const next = computeVirtualRange(scrollTop, viewportHeight, totalRows)
        return next.start === current.start && next.end === current.end ? current : next
      })
    },
    [],
  )

  // Reset scroll position and virtual window only when switching repositories.
  useLayoutEffect(() => {
    pendingFocusOidRef.current = null
    const list = listRef.current
    if (list) list.scrollTop = 0
    const height = list?.clientHeight || viewportHeightRef.current
    if (height > 0) viewportHeightRef.current = height
    syncVirtualRange(0, height, { force: true })
  }, [projectPath, syncVirtualRange])

  // A new row height keeps the commits in view where they were.
  const drawnRowHeight = useRef(rowHeight)
  useLayoutEffect(() => {
    const list = listRef.current
    const previous = drawnRowHeight.current
    drawnRowHeight.current = rowHeight
    if (!list || previous === rowHeight) return
    list.scrollTop = (list.scrollTop * rowHeight) / previous
    syncVirtualRange(list.scrollTop, viewportHeightRef.current, { force: true })
  }, [rowHeight, syncVirtualRange])

  // Keep the mounted window aligned whenever commit pages append or refresh.
  useLayoutEffect(() => {
    const list = listRef.current
    const scrollTop = list?.scrollTop ?? 0
    const height = list?.clientHeight || viewportHeightRef.current
    if (height > 0) viewportHeightRef.current = height
    syncVirtualRange(scrollTop, height, { totalRows: commits.length })
  }, [commits.length, syncVirtualRange])

  // Track scroll container resizes (pane resize, inspector open/close/drag).
  useEffect(() => {
    const list = listRef.current
    if (!list) return
    const measure = () => {
      const nextHeight = list.clientHeight
      if (nextHeight <= 0) return
      viewportHeightRef.current = nextHeight
      syncVirtualRange(list.scrollTop, nextHeight)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(list)
    return () => observer.disconnect()
  }, [syncVirtualRange])

  // Cancel any pending rAF scroll check on unmount.
  useEffect(
    () => () => {
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current)
        scrollRafRef.current = null
      }
    },
    [],
  )

  const handleScroll = useCallback(() => {
    if (scrollRafRef.current !== null) return
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null
      const list = listRef.current
      if (!list) return
      const height = list.clientHeight || viewportHeightRef.current
      if (height > 0) viewportHeightRef.current = height
      syncVirtualRange(list.scrollTop, height)

      const state = latestRef.current
      if (
        state.hasMore &&
        !state.loadingMore &&
        !state.loadMoreError &&
        list.scrollHeight - (list.scrollTop + height) <= LOAD_MORE_THRESHOLD_PX
      ) {
        state.onLoadMore()
      }
    })
  }, [syncVirtualRange])

  // Automatically load the next page when the user scrolls near the bottom sentinel.
  useEffect(() => {
    const sentinel = sentinelRef.current
    const root = listRef.current
    if (!sentinel || !root || !hasMore || loadingMore || loadMoreError) {
      return
    }
    if (typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) onLoadMore()
      },
      { root, rootMargin: '160px' },
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [hasMore, loadingMore, loadMoreError, onLoadMore])

  const scrollIndexIntoView = useCallback(
    (index: number, focusOid?: string) => {
      const list = listRef.current
      if (!list) return
      const rowTop = LIST_PADDING_Y + index * rowHeight
      const rowBottom = rowTop + rowHeight
      const viewTop = list.scrollTop
      const viewHeight = list.clientHeight || viewportHeightRef.current
      let nextTop = viewTop
      if (rowTop < viewTop) {
        nextTop = rowTop
      } else if (rowBottom > viewTop + viewHeight) {
        nextTop = Math.max(0, rowBottom - viewHeight)
      }
      if (nextTop !== viewTop) {
        list.scrollTop = nextTop
      }
      syncVirtualRange(nextTop, viewHeight, { ensureIndex: index })

      if (focusOid) {
        const existing = rowRefs.current.get(focusOid)
        if (existing) {
          pendingFocusOidRef.current = null
          existing.focus({ preventScroll: true })
        } else {
          pendingFocusOidRef.current = focusOid
        }
      }
    },
    [rowHeight, syncVirtualRange],
  )

  useEffect(() => {
    scrollToIndexRef.current = (index: number) => scrollIndexIntoView(index)
    return () => {
      scrollToIndexRef.current = null
    }
  }, [scrollIndexIntoView, scrollToIndexRef])

  // Focus a target row as soon as the virtualized window mounts it (e.g. Home/End jumps).
  useLayoutEffect(() => {
    const pendingOid = pendingFocusOidRef.current
    if (!pendingOid) return
    const rowEl = rowRefs.current.get(pendingOid)
    if (!rowEl) return
    pendingFocusOidRef.current = null
    rowEl.focus({ preventScroll: true })
  }, [range.start, range.end, selectedOid])

  const registerRowRef = useCallback((oid: string, el: HTMLButtonElement | null) => {
    if (el) rowRefs.current.set(oid, el)
    else rowRefs.current.delete(oid)
  }, [])

  const formatMoreRefs = useCallback((count: number) => t('graph.moreRefs', { count }), [t])

  const handleListKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (commits.length === 0) return
      if (event.key === 'Escape' && selectedOid) {
        event.preventDefault()
        onSelectCommit(null)
        return
      }
      if (
        event.key !== 'ArrowDown' &&
        event.key !== 'ArrowUp' &&
        event.key !== 'Home' &&
        event.key !== 'End'
      ) {
        return
      }
      event.preventDefault()
      const currentIndex = selectedOid ? (rowLayoutByOid.get(selectedOid)?.row ?? -1) : -1
      let nextIndex: number
      if (event.key === 'Home') nextIndex = 0
      else if (event.key === 'End') nextIndex = commits.length - 1
      else if (event.key === 'ArrowDown') {
        nextIndex = currentIndex < 0 ? 0 : Math.min(commits.length - 1, currentIndex + 1)
      } else {
        nextIndex = currentIndex <= 0 ? 0 : currentIndex - 1
      }
      const next = commits[nextIndex]
      if (!next) return
      onSelectCommit(next.oid)
      scrollIndexIntoView(nextIndex, next.oid)
    },
    [commits, onSelectCommit, rowLayoutByOid, scrollIndexIntoView, selectedOid],
  )

  const effectiveRange =
    commits.length === 0
      ? EMPTY_RANGE
      : range.start < commits.length && range.end > range.start
        ? { start: range.start, end: Math.min(range.end, commits.length) }
        : computeVirtualRange(0, DEFAULT_VIEWPORT_HEIGHT, commits.length)

  const renderStart = effectiveRange.start
  const renderEnd = effectiveRange.end
  const totalTrackHeight = commits.length * rowHeight + LIST_PADDING_Y * 2
  const sliceTop = LIST_PADDING_Y + renderStart * rowHeight

  const visibleRows = []
  for (let index = renderStart; index < renderEnd; index++) {
    const commit = commits[index]!
    visibleRows.push(
      <GraphCommitRow
        key={commit.oid}
        commit={commit}
        rowIndex={index}
        totalCount={commits.length}
        graphWidth={graphWidth}
        selected={commit.oid === selectedOid}
        language={language}
        formatMoreRefs={formatMoreRefs}
        registerRowRef={registerRowRef}
        onSelect={onSelectCommit}
      />,
    )
  }

  return (
    <div
      ref={listRef}
      role="listbox"
      aria-label={t('graph.listLabel')}
      tabIndex={-1}
      onScroll={handleScroll}
      onKeyDown={handleListKeyDown}
      className="relative isolate [--glide-fill-bg:var(--bg-hover)] min-h-0 flex-1 overflow-y-auto overscroll-contain outline-none"
    >
      <div className="relative" style={{ height: totalTrackHeight }}>
        <div
          className="absolute inset-x-0 top-0 flex flex-col"
          style={{ transform: `translate3d(0, ${sliceTop}px, 0)` }}
        >
          {visibleRows}
        </div>
        <GraphViewportSvg
          rows={rows}
          startIndex={renderStart}
          endIndex={renderEnd}
          graphWidth={graphWidth}
          headOid={headOid}
          topOffset={sliceTop}
        />
      </div>
      {hasMore && (
        <div
          ref={sentinelRef}
          className="flex items-center gap-2 border-t border-subtle px-2.5 py-2"
        >
          <ContinuationRails lanes={openLanes} width={graphWidth} />
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="xs"
              data-graph-load-more=""
              disabled={loadingMore}
              onClick={onLoadMore}
              className="gap-1.5"
            >
              {loadingMore && <Spinner className="size-3" />}
              {loadingMore ? t('graph.loadingMore') : t('graph.loadMore')}
            </Button>
            {loadMoreError && (
              <span className="min-w-0 truncate text-small text-danger" title={loadMoreError}>
                {loadMoreError.split('\n')[0]}
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  )
})

interface VerticalSegment {
  col: number
  color: number
  y1: number
  y2: number
}

interface ViewportGraphNode {
  oid: string
  cx: number
  cy: number
  color: string
  isMerge: boolean
  isHead: boolean
}

/**
 * Single viewport-sliced SVG overlay covering only the mounted virtual rows. Coalesces contiguous
 * vertical lane rails and batches strokes by color slot (at most 8 straight + 8 curved paths)
 * regardless of total commit count or branch fan-out.
 */
const GraphViewportSvg = memo(function GraphViewportSvg({
  rows,
  startIndex,
  endIndex,
  graphWidth,
  headOid,
  topOffset,
}: {
  rows: readonly BranchGraphRowLayout[]
  startIndex: number
  endIndex: number
  graphWidth: number
  headOid: string | null
  topOffset: number
}) {
  const rowHeight = BASE_ROW_HEIGHT * useUiScale()
  const geometry = useMemo(() => {
    const sliceCount = Math.max(0, endIndex - startIndex)
    if (sliceCount === 0) return null

    const straightBuckets: string[][] = Array.from({ length: BRANCH_GRAPH_LANE_COUNT }, () => [])
    const curvedBuckets: string[][] = Array.from({ length: BRANCH_GRAPH_LANE_COUNT }, () => [])
    const activeVertical = new Map<number, VerticalSegment>()
    const nodes: ViewportGraphNode[] = new Array(sliceCount)

    const flushSegment = (seg: VerticalSegment): void => {
      const x = xOf(seg.col)
      straightBuckets[laneColorSlot(seg.color)]!.push(`M ${x} ${seg.y1} L ${x} ${seg.y2}`)
    }

    const pushVertical = (col: number, color: number, y1: number, y2: number): void => {
      const prev = activeVertical.get(col)
      if (prev && prev.color === color && prev.y2 === y1) {
        prev.y2 = y2
        return
      }
      if (prev) flushSegment(prev)
      activeVertical.set(col, { col, color, y1, y2 })
    }

    for (let localIndex = 0; localIndex < sliceCount; localIndex++) {
      const rowLayout = rows[startIndex + localIndex]!
      const yTop = localIndex * rowHeight
      const yMid = yTop + rowHeight / 2
      const yBottom = yTop + rowHeight

      for (const rail of rowLayout.passThrough) {
        pushVertical(rail.col, rail.color, yTop, yBottom)
      }
      for (const edge of rowLayout.inEdges) {
        if (edge.fromCol === edge.toCol) {
          pushVertical(edge.fromCol, edge.color, yTop, yMid)
        } else {
          curvedBuckets[laneColorSlot(edge.color)]!.push(
            edgePath(edge.fromCol, edge.toCol, yTop, yMid),
          )
        }
      }
      for (const edge of rowLayout.outEdges) {
        if (edge.fromCol === edge.toCol) {
          pushVertical(edge.fromCol, edge.color, yMid, yBottom)
        } else {
          curvedBuckets[laneColorSlot(edge.color)]!.push(
            edgePath(edge.fromCol, edge.toCol, yMid, yBottom),
          )
        }
      }

      nodes[localIndex] = {
        oid: rowLayout.oid,
        cx: xOf(rowLayout.col),
        cy: yMid,
        color: laneColorVar(rowLayout.color),
        isMerge: rowLayout.isMerge,
        isHead: rowLayout.oid === headOid,
      }
    }

    for (const seg of activeVertical.values()) flushSegment(seg)

    const straightPaths: Array<{ colorIndex: number; d: string }> = []
    const curvedPaths: Array<{ colorIndex: number; d: string }> = []
    for (let colorIndex = 0; colorIndex < BRANCH_GRAPH_LANE_COUNT; colorIndex++) {
      const straight = straightBuckets[colorIndex]!
      if (straight.length > 0) straightPaths.push({ colorIndex, d: straight.join(' ') })
      const curved = curvedBuckets[colorIndex]!
      if (curved.length > 0) curvedPaths.push({ colorIndex, d: curved.join(' ') })
    }

    return {
      height: sliceCount * rowHeight,
      straightPaths,
      curvedPaths,
      nodes,
    }
  }, [rows, startIndex, endIndex, headOid, rowHeight])

  if (!geometry) return null

  return (
    <svg
      aria-hidden
      width={graphWidth}
      height={geometry.height}
      viewBox={`0 0 ${graphWidth} ${geometry.height}`}
      className="pointer-events-none absolute top-0 left-2.5 overflow-visible"
      style={{ transform: `translate3d(0, ${topOffset}px, 0)` }}
    >
      {geometry.straightPaths.map((path) => (
        <path
          key={`straight-${path.colorIndex}`}
          d={path.d}
          fill="none"
          stroke={laneColorVar(path.colorIndex)}
          strokeWidth={1.75}
          strokeLinecap="round"
        />
      ))}
      {geometry.curvedPaths.map((path) => (
        <path
          key={`curved-${path.colorIndex}`}
          d={path.d}
          fill="none"
          stroke={laneColorVar(path.colorIndex)}
          strokeWidth={1.75}
          strokeLinecap="round"
        />
      ))}
      {geometry.nodes.map((node) =>
        node.isHead ? (
          <circle
            key={`head-${node.oid}`}
            cx={node.cx}
            cy={node.cy}
            r={6.5}
            fill="none"
            stroke={node.color}
            strokeWidth={1.5}
            strokeOpacity={0.45}
          />
        ) : null,
      )}
      {geometry.nodes.map((node) => (
        <circle
          key={node.oid}
          cx={node.cx}
          cy={node.cy}
          r={node.isMerge ? 4.25 : 3.75}
          fill={node.isMerge ? 'var(--bg-app)' : node.color}
          stroke={node.isMerge ? node.color : 'var(--bg-app)'}
          strokeWidth={node.isMerge ? 2 : 1.75}
        />
      ))}
    </svg>
  )
})

const CommitTime = memo(function CommitTime({
  authoredAt,
  language,
}: {
  authoredAt: number
  language: string
}) {
  const relative = useClock((now) => longAgo(authoredAt, now))
  const exact = useMemo(() => {
    void language
    return fullTime(authoredAt)
  }, [authoredAt, language])

  return (
    <span className="w-14 shrink-0 text-right text-caption text-placeholder tabular" title={exact}>
      {relative}
    </span>
  )
})

const GraphCommitRow = memo(function GraphCommitRow({
  commit,
  rowIndex,
  totalCount,
  graphWidth,
  selected,
  language,
  formatMoreRefs,
  registerRowRef,
  onSelect,
}: {
  commit: BranchGraphCommit
  rowIndex: number
  totalCount: number
  graphWidth: number
  selected: boolean
  language: string
  formatMoreRefs: (count: number) => string
  registerRowRef: (oid: string, el: HTMLButtonElement | null) => void
  onSelect: (oid: string) => void
}) {
  const visibleRefs =
    commit.refs.length <= MAX_INLINE_REFS ? commit.refs : commit.refs.slice(0, MAX_INLINE_REFS)
  const extraRefCount = Math.max(0, commit.refs.length - MAX_INLINE_REFS)
  const extraRefsTitle =
    extraRefCount > 0
      ? commit.refs
          .slice(MAX_INLINE_REFS)
          .map((ref) => ref.name)
          .join(', ')
      : undefined

  const setRef = useCallback(
    (el: HTMLButtonElement | null) => registerRowRef(commit.oid, el),
    [commit.oid, registerRowRef],
  )
  const handleClick = useCallback(() => onSelect(commit.oid), [commit.oid, onSelect])

  return (
    <button
      ref={setRef}
      type="button"
      role="option"
      aria-selected={selected}
      aria-setsize={totalCount}
      aria-posinset={rowIndex + 1}
      data-graph-commit={commit.oid}
      data-selected={selected || undefined}
      onClick={handleClick}
      className={cn(
        'group flex h-9 w-full min-w-0 items-center gap-2 pr-3 pl-2.5 text-left outline-none transition-colors duration-(--duration-fast) focus-visible:focus-ring',
        selected && 'bg-selected',
      )}
    >
      <span aria-hidden className="shrink-0" style={{ width: graphWidth }} />

      {visibleRefs.length > 0 && (
        <span className="flex shrink-0 items-center gap-1">
          {visibleRefs.map((badge) => (
            <RefBadge key={`${badge.kind}:${badge.name}`} badge={badge} />
          ))}
          {extraRefCount > 0 && (
            <span
              title={extraRefsTitle}
              className="inline-flex h-4.5 shrink-0 items-center rounded-full bg-subtle px-1.5 text-caption font-medium text-tertiary tabular"
            >
              {formatMoreRefs(extraRefCount)}
            </span>
          )}
        </span>
      )}

      <span
        className={cn(
          'min-w-0 flex-1 truncate text-control text-primary',
          selected && 'font-medium',
        )}
        title={commit.subject}
      >
        {commit.subject}
      </span>

      <span
        className="inline-flex shrink-0 items-center gap-1.5"
        title={
          commit.authorEmail ? `${commit.authorName} <${commit.authorEmail}>` : commit.authorName
        }
      >
        <CommitAuthorAvatar name={commit.authorName} email={commit.authorEmail} size={18} />
        <span className="hidden max-w-24 truncate text-caption text-tertiary sm:inline">
          {commit.authorName}
        </span>
      </span>
      <span className="shrink-0 font-mono text-code-sm text-tertiary tabular">
        {commit.shortOid}
      </span>
      <CommitTime authoredAt={commit.authoredAt} language={language} />
    </button>
  )
})

const RefBadge = memo(function RefBadge({ badge }: { badge: BranchGraphRef }) {
  const icon =
    badge.kind === 'tag' ? Tag01Icon : badge.kind === 'head' ? GitCommitIcon : GitBranchIcon

  return (
    <span
      data-graph-ref={badge.name}
      data-ref-kind={badge.kind}
      data-ref-current={badge.current || undefined}
      title={badge.name}
      className={cn(
        'inline-flex h-4.5 max-w-36 shrink-0 items-center gap-1 rounded-full px-1.75 text-caption leading-none font-medium whitespace-nowrap',
        badge.current
          ? 'bg-(--primary-from) text-(--primary-foreground) ring-1 ring-inset ring-(--primary-foreground)/20'
          : badge.kind === 'tag'
            ? 'bg-warning-tint text-warning ring-1 ring-inset ring-border-subtle'
            : badge.kind === 'remote'
              ? 'bg-hover text-secondary ring-1 ring-inset ring-border-subtle'
              : 'bg-subtle text-primary ring-1 ring-inset ring-border-default',
      )}
    >
      <Glyph icon={icon} size={11} className="shrink-0" />
      <span className="min-w-0 truncate">{badge.name}</span>
    </span>
  )
})

const ContinuationRails = memo(function ContinuationRails({
  lanes,
  width,
}: {
  lanes: readonly GraphLaneLine[]
  width: number
}) {
  const continuationHeight = BASE_CONTINUATION_HEIGHT * useUiScale()
  const pathsByColor = useMemo(() => {
    const buckets: string[][] = Array.from({ length: BRANCH_GRAPH_LANE_COUNT }, () => [])
    for (const lane of lanes) {
      const x = xOf(lane.col)
      buckets[laneColorSlot(lane.color)]!.push(`M ${x} 0 L ${x} ${continuationHeight}`)
    }
    const result: Array<{ colorIndex: number; d: string }> = []
    for (let colorIndex = 0; colorIndex < BRANCH_GRAPH_LANE_COUNT; colorIndex++) {
      const segments = buckets[colorIndex]!
      if (segments.length > 0) result.push({ colorIndex, d: segments.join(' ') })
    }
    return result
  }, [lanes, continuationHeight])

  return (
    <svg
      aria-hidden
      width={width}
      height={continuationHeight}
      viewBox={`0 0 ${width} ${continuationHeight}`}
      className="shrink-0"
    >
      {pathsByColor.map((path) => (
        <path
          key={`open-${path.colorIndex}`}
          d={path.d}
          fill="none"
          stroke={laneColorVar(path.colorIndex)}
          strokeWidth={1.75}
          strokeDasharray="3 3"
          strokeOpacity={0.65}
        />
      ))}
    </svg>
  )
})

const CommitInspector = memo(function CommitInspector({
  projectPath,
  panelProjectPath,
  commit,
  laneColor,
  loadedOids,
  onSelectParent,
  onClose,
}: {
  projectPath: string
  panelProjectPath?: string
  commit: BranchGraphCommit
  laneColor: string
  loadedOids: ReadonlyMap<string, BranchGraphCommit>
  onSelectParent: (oid: string) => void
  onClose: () => void
}) {
  const { t } = useTranslation('git')
  const sessionId = useLinkSessionId()
  const status = useGitStore((s) => s.status[projectPath])
  const activeStatus: GitStatus | undefined = status?.repo ? status : undefined
  const details = useCommit(projectPath, commit.oid, true)
  const [manualExpanded, setManualExpanded] = useState<ReadonlySet<string> | null>(null)
  const remoteHost = remoteHostOf(activeStatus?.remote)
  const commitUrl = remoteCommitUrl(activeStatus?.remote, commit.oid)

  const files = details.data?.files ?? null
  const parents = details.data?.parents ?? commit.parents
  const expandedPaths = useMemo(() => {
    if (manualExpanded !== null) return manualExpanded
    const first = files?.[0]?.path
    return first ? new Set([first]) : new Set<string>()
  }, [manualExpanded, files])

  const toggleFile = useCallback(
    (path: string) => {
      setManualExpanded((prev) => {
        const base = prev ?? (files?.[0]?.path ? new Set([files[0].path]) : new Set<string>())
        return toggleExpandedPath(base, path)
      })
    },
    [files],
  )

  const insertions = files?.reduce((sum, file) => sum + (file.insertions ?? 0), 0) ?? 0
  const deletions = files?.reduce((sum, file) => sum + (file.deletions ?? 0), 0) ?? 0

  return (
    <div data-graph-detail={commit.oid} className="flex h-full min-h-0 flex-col bg-surface">
      <div className="flex shrink-0 items-center gap-1.5 border-b border-subtle px-3 py-1.5">
        <span
          aria-hidden
          className="size-2.5 shrink-0 rounded-full"
          style={{ backgroundColor: laneColor }}
        />
        <span
          data-selectable=""
          className="font-mono text-code-sm font-medium text-primary tabular"
          title={commit.oid}
        >
          {commit.shortOid}
        </span>
        <CopyButton text={commit.oid} label={t('timeline.copyId')} />
        <span className="flex-1" />
        {remoteHost && commitUrl && (
          <Tooltip>
            <TooltipTrigger
              render={
                <a
                  {...sessionLinkProps(commitUrl, sessionId)}
                  aria-label={t(
                    remoteHost.provider === 'gitlab'
                      ? 'timeline.openOnGitLab'
                      : 'timeline.openOnGitHub',
                  )}
                  className="inline-flex size-6 items-center justify-center rounded-md text-tertiary outline-none hover:bg-hover hover:text-primary focus-ring"
                />
              }
            >
              <Glyph icon={LinkSquare02Icon} size={13} />
            </TooltipTrigger>
            <TooltipContent>
              {t(
                remoteHost.provider === 'gitlab'
                  ? 'timeline.openOnGitLab'
                  : 'timeline.openOnGitHub',
              )}
            </TooltipContent>
          </Tooltip>
        )}
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="quiet"
                size="icon-xs"
                aria-label={t('graph.closeDetails')}
                onClick={onClose}
                className="text-tertiary"
              />
            }
          >
            <Glyph icon={Cancel01Icon} size={13} />
          </TooltipTrigger>
          <TooltipContent>{t('graph.closeDetails')}</TooltipContent>
        </Tooltip>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-2.5">
        <div className="flex flex-col gap-1.5">
          <h3
            data-selectable=""
            className="text-row leading-snug font-semibold text-primary [overflow-wrap:anywhere]"
          >
            {details.data?.subject ?? commit.subject}
          </h3>
          {details.data?.body && (
            <p
              data-selectable=""
              className="text-small leading-relaxed whitespace-pre-wrap text-secondary [overflow-wrap:anywhere]"
            >
              {details.data.body}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-caption text-tertiary">
            <CommitAuthorAvatar
              name={details.data?.authorName ?? commit.authorName}
              email={details.data?.authorEmail ?? commit.authorEmail}
              size={20}
            />
            <span data-selectable="" className="font-medium text-secondary">
              {details.data?.authorName ?? commit.authorName}
            </span>
            {(details.data?.authorEmail ?? commit.authorEmail) && (
              <span data-selectable="" className="font-mono text-code-sm">
                &lt;{details.data?.authorEmail ?? commit.authorEmail}&gt;
              </span>
            )}
            <span aria-hidden>·</span>
            <span data-selectable="">
              {fullTime(details.data?.authoredAt ?? commit.authoredAt)}
            </span>
          </div>
          {commit.refs.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 pt-0.5">
              {commit.refs.map((badge) => (
                <RefBadge key={`detail:${badge.kind}:${badge.name}`} badge={badge} />
              ))}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-caption text-tertiary">
            <span>
              {parents.length === 0
                ? t('graph.rootCommit')
                : parents.length === 1
                  ? t('graph.parent')
                  : t('graph.parents')}
            </span>
            {parents.map((parentOid) => {
              const shortParent = parentOid.slice(0, 7)
              const known = loadedOids.has(parentOid)
              return known ? (
                <button
                  key={parentOid}
                  type="button"
                  data-graph-parent={parentOid}
                  aria-label={t('graph.jumpToParent', { oid: shortParent })}
                  title={parentOid}
                  onClick={() => onSelectParent(parentOid)}
                  className="inline-flex h-5 items-center rounded-md bg-subtle px-1.5 font-mono text-code-sm text-secondary transition-colors hover:bg-hover hover:text-primary focus-visible:focus-ring"
                >
                  {shortParent}
                </button>
              ) : (
                <span
                  key={parentOid}
                  title={parentOid}
                  className="inline-flex h-5 items-center rounded-md bg-subtle/60 px-1.5 font-mono text-code-sm text-tertiary"
                >
                  {shortParent}
                </span>
              )
            })}
          </div>
        </div>

        <div className="mt-3 border-t border-subtle pt-2.5">
          {!details.data ? (
            details.error ? (
              <ErrorRow message={details.error} />
            ) : (
              <div className="flex flex-col gap-2" aria-busy="true">
                <Skeleton className="h-3.5 w-36" />
                <Skeleton className="h-7 w-full" />
                <Skeleton className="h-7 w-5/6" />
              </div>
            )
          ) : details.data.files.length === 0 ? (
            <p className="text-small text-tertiary">{t('graph.noChangedFiles')}</p>
          ) : (
            <>
              <div className="mb-1.5 flex items-center gap-2 text-small text-tertiary">
                <span className="font-medium text-primary">
                  {t('timeline.files', { count: details.data.files.length })}
                </span>
                <LineCounts insertions={insertions} deletions={deletions} />
              </div>
              <div
                ref={FILES_GLIDE}
                className="relative isolate [--glide-fill-bg:var(--bg-hover)] flex flex-col gap-1"
              >
                {details.data.files.map((file) => (
                  <CommitFileEntry
                    key={`${file.oldPath ?? ''}\0${file.path}`}
                    projectPath={projectPath}
                    panelProjectPath={panelProjectPath}
                    status={activeStatus}
                    commitOid={commit.oid}
                    file={file}
                    expanded={expandedPaths.has(file.path)}
                    onToggle={() => toggleFile(file.path)}
                  />
                ))}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
})

function CommitFileEntry({
  projectPath,
  panelProjectPath,
  status,
  commitOid,
  file,
  expanded,
  onToggle,
}: {
  projectPath: string
  panelProjectPath?: string
  status: GitStatus | undefined
  commitOid: string
  file: ChangedFile
  expanded: boolean
  onToggle: () => void
}) {
  const { t } = useTranslation('git')
  const regionId = useId()
  const slash = file.path.lastIndexOf('/')
  const name = file.path.slice(slash + 1)
  const folder = slash < 0 ? '' : file.path.slice(0, slash).split('/').slice(-2).join('/')
  const root = status?.repo?.root ?? status?.projectPath ?? projectPath
  const targetFolder = panelProjectPath ?? status?.projectPath ?? projectPath
  const inProject =
    !status || file.status === 'deleted'
      ? null
      : panelProjectPath
        ? repoFileInProject(root, panelProjectPath, file.path)
        : projectRelative(root, status.projectPath, file.path)
  const openProjectFile =
    inProject !== null ? () => openFile(targetFolder, inProject, null, KEPT) : undefined
  const openFullDiff = status
    ? () =>
        openChangeDiff(status, file, commitOid, {
          ...KEPT,
          preview: true,
          ...(panelProjectPath && { panelProjectPath }),
        })
    : undefined
  const shown = useIsShownDiff({
    path: file.path,
    ref: commitOid,
    ...(panelProjectPath && { repoPath: status?.projectPath ?? projectPath }),
  })

  return (
    <div
      data-kettu-slot="git-change-row"
      data-graph-file={file.path}
      data-expanded={expanded || undefined}
      aria-current={shown || undefined}
      className={cn(
        'rounded-xl transition-colors',
        expanded ? 'bg-card shadow-card' : shown && 'bg-selected',
      )}
    >
      <div className="flex h-8 items-center gap-2 px-2">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={regionId}
          aria-label={t(expanded ? 'pane.changes.collapseDiff' : 'pane.changes.expandDiff', {
            name,
          })}
          title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
          onClick={onToggle}
          className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-md text-left outline-none focus-visible:focus-ring"
        >
          <Glyph
            icon={ArrowRight01Icon}
            size={12}
            className={cn(
              'shrink-0 text-placeholder transition-transform duration-(--duration-fast) motion-reduce:transition-none',
              expanded && 'rotate-90 text-secondary',
            )}
          />
          <ChangeBadge status={file.status} />
          <span className="min-w-0 shrink truncate text-ui text-primary">{name}</span>
          <span className="min-w-0 flex-1 truncate text-small text-tertiary">{folder}</span>
        </button>
        {openFullDiff && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="quiet"
                  size="icon-xs"
                  aria-label={t('pane.changes.openDiffTab')}
                  onClick={(event) => {
                    event.stopPropagation()
                    openFullDiff()
                  }}
                  className="shrink-0 text-tertiary"
                />
              }
            >
              <Glyph icon={LinkSquare02Icon} size={13} />
            </TooltipTrigger>
            <TooltipContent>{t('pane.changes.openDiffTab')}</TooltipContent>
          </Tooltip>
        )}
        <LineCounts insertions={file.insertions} deletions={file.deletions} />
      </div>
      {expanded && (
        <CommitFileDiff
          id={regionId}
          name={name}
          projectPath={projectPath}
          commitOid={commitOid}
          file={file}
          onOpenTab={openFullDiff}
          onOpenFile={openProjectFile}
        />
      )}
    </div>
  )
}

function CommitFileDiff({
  id,
  name,
  projectPath,
  commitOid,
  file,
  onOpenTab,
  onOpenFile,
}: {
  id: string
  name: string
  projectPath: string
  commitOid: string
  file: ChangedFile
  onOpenTab?: () => void
  onOpenFile?: () => void
}) {
  const { t } = useTranslation('git')
  const { data, error, retry } = useCommitFileDiff(projectPath, commitOid, file, true)
  const view = useMemo(() => prepareInlineDiff(file, data, error), [file, data, error])

  let body
  if (view.kind === 'loading') {
    body = (
      <div className="flex flex-col gap-1.5 px-3 py-3" aria-busy="true">
        <Skeleton className="h-3 w-2/3" />
        <Skeleton className="h-3 w-1/2" />
        <Skeleton className="h-3 w-3/4" />
      </div>
    )
  } else if (view.kind === 'error') {
    body = (
      <div className="flex flex-col gap-2 px-3 py-2.5">
        <ErrorRow message={view.error} />
        <div className="flex flex-wrap items-center gap-1.5">
          <Button variant="outline" size="xs" onClick={retry}>
            {t('pane.changes.retry')}
          </Button>
          {onOpenTab && (
            <Button variant="quiet" size="xs" onClick={onOpenTab}>
              {t('pane.changes.openFullDiff')}
            </Button>
          )}
        </div>
      </div>
    )
  } else if (view.kind !== 'diff') {
    const message =
      view.kind === 'binary'
        ? t('pane.changes.binary')
        : view.kind === 'too-large'
          ? view.reason === 'diff-too-large'
            ? view.canOpenFullDiff
              ? t('pane.changes.tooLarge')
              : t('pane.changes.tooLargeDiff')
            : view.reason === 'long-lines'
              ? view.canOpenFullDiff
                ? t('pane.changes.tooLargeLongLinesInline')
                : t('pane.changes.tooLargeLongLines')
              : t('pane.changes.tooLargeFile')
          : view.kind === 'renamed-only'
            ? t('pane.changes.renamedOnly', { oldPath: view.oldPath })
            : view.kind === 'empty-added'
              ? t('pane.changes.emptyAdded')
              : view.kind === 'empty-deleted'
                ? t('pane.changes.emptyDeleted')
                : t('pane.changes.same')
    const showOpenFile = view.kind === 'too-large' && !view.canOpenFullDiff
    body = (
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5">
        <p className="min-w-0 text-small text-tertiary [overflow-wrap:anywhere]">{message}</p>
        {showOpenFile
          ? onOpenFile && (
              <Button variant="quiet" size="xs" onClick={onOpenFile} className="shrink-0">
                {t('pane.changes.openInFiles')}
              </Button>
            )
          : onOpenTab && (
              <Button variant="quiet" size="xs" onClick={onOpenTab} className="shrink-0">
                {t('pane.changes.openFullDiff')}
              </Button>
            )}
      </div>
    )
  } else {
    body = (
      <>
        {file.oldPath && file.oldPath !== file.path && (
          <div
            className="truncate border-b border-subtle bg-subtle/60 px-3 py-1 font-mono text-code-sm text-tertiary"
            title={`${file.oldPath} → ${file.path}`}
          >
            {file.oldPath} → {file.path}
          </div>
        )}
        <div className="max-h-80 overflow-auto overscroll-contain">
          <Diff
            path={file.path}
            oldPath={file.oldPath}
            oldText={view.oldText}
            newText={view.newText}
            patch={view.patch}
            overflow="scroll"
            layout="unified"
            className="git-inline-diff"
          />
        </div>
        {(view.partial || view.truncated) && (
          <div className="flex items-center justify-between gap-2 border-t border-subtle bg-subtle/60 px-3 py-1.5 text-small text-tertiary">
            <span className="min-w-0 truncate">
              {view.partial
                ? view.truncated && view.totalLines !== null
                  ? t('pane.changes.partialPatchTruncated', {
                      shown: view.shownLines,
                      total: view.totalLines,
                    })
                  : t('pane.changes.partialPatch')
                : view.totalLines !== null
                  ? t('pane.changes.truncated', {
                      shown: view.shownLines,
                      total: view.totalLines,
                    })
                  : t('pane.changes.truncatedGeneric')}
            </span>
            {onOpenTab && (
              <Button variant="quiet" size="xs" onClick={onOpenTab} className="shrink-0">
                {view.partial ? t('pane.changes.openInTab') : t('pane.changes.openFullDiff')}
              </Button>
            )}
          </div>
        )}
      </>
    )
  }

  return (
    <div
      id={id}
      role="region"
      aria-label={t('pane.changes.inlineDiffRegion', { name })}
      data-graph-file-diff={file.path}
      className="overflow-hidden rounded-b-xl border-t border-subtle"
    >
      {body}
    </div>
  )
}

function GraphLoading() {
  return (
    <div className="flex flex-col gap-2 px-3 py-3" aria-busy="true">
      {Array.from({ length: 8 }, (_, index) => (
        <div key={index} className="flex h-7 items-center gap-3">
          <Skeleton className="size-3 rounded-full" />
          <Skeleton className="h-3.5 flex-1" style={{ maxWidth: `${78 - (index % 4) * 12}%` }} />
          <Skeleton className="h-3 w-12" />
        </div>
      ))}
    </div>
  )
}
