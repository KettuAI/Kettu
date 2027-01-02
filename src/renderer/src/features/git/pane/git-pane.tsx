import '@renderer/styles/git.css'
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  Cancel01Icon,
  FolderAddIcon,
  GitBranchIcon,
  GitCompareIcon,
  Layers01Icon,
  RefreshIcon,
  Search01Icon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import {
  changedFileCount,
  GIT_CHANGES_LIMIT,
  type ChangedFile,
  type ChangeSelection,
} from '@shared/git'
import { planCommitActions } from '@shared/git-commit'
import { HISTORY_GRAPH_MAX_SIDE_LANES } from '@shared/git-history-graph'
import { matchesShortcutEvent, resolveShortcut } from '@shared/shortcuts'
import { emitAppEvent } from '@renderer/app/events'
import { Button } from '@renderer/components/ui/button'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@renderer/components/ui/tabs'
import { toast } from '@renderer/components/ui/toast'
import { HostFolderDialog } from '@renderer/features/session/new-session/host-folder-dialog'
import { LinkSessionContext } from '@renderer/features/session/open-link'
import { TurnDots } from '@renderer/features/session/turn-dots'
import { Glyph } from '@renderer/features/shell/glyph'
import { PaneTitleContext } from '@renderer/features/shell/pane-title'
import { TitlePlace } from '@renderer/features/shell/title-place'
import { PaneBody, PaneEmpty, PaneIcon } from '@renderer/features/shell/panel-button'
import { TabName } from '@renderer/features/tab-window/window-menu'
import { errorMessage, host } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { platform } from '@renderer/lib/platform'
import { isShortcutRecordingActive } from '@renderer/lib/shortcuts'
import { useFilesStore } from '@renderer/stores/files'
import { getCommitAction } from '@renderer/stores/git-commit-action'
import { useSettingsStore } from '@renderer/stores/settings'
import {
  addProjectRepository,
  cancelProjectDeepScan,
  deepScanProjectRepositories,
  ghStateOf,
  glabStateOf,
  loadProjectRepositories,
  refreshGitProject,
  rescanProjectRepositories,
  selectProjectRepository,
  setGitPaneTab,
  setLeftOut,
  useGitStore,
  type GitPaneTab,
} from '@renderer/stores/git'
import {
  prunePartialSelections,
  reconcilePartialSelections,
} from '@renderer/stores/git-partial-selection'
import {
  findProjectForRepoPath,
  formatRepoLocation,
  isPathWithinRepo,
  isSingleRootRepoProject,
  mergeRepositoryItems,
  needsRepositorySummaries,
  normalizeRepoPathKey,
  repoPathBasename,
  resolveActiveRepository,
  sameRepoPath,
  statusChangedCount,
  taskRepositoryBranch,
  type MergedRepositoryItem,
} from '@renderer/stores/project-repos'
import { useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { usePanelProjectOwner } from '@renderer/stores/panel-owner'
import { showRepositories } from '@renderer/stores/turn-repositories'
import { panelSession } from '@renderer/stores/view'
import { handOffText } from '../hand-off'
import { HistoryScopePicker, HistorySearchButton } from '../history/history-controls'
import { HistoryFilterField } from '../history/history-filter-field'
import { branchGraphFilterKey } from '../history/history-filter-model'
import { HistoryPage } from '../history/history-page'
import { useHistoryScope } from '../history/history-scope'
import { useHistoryFilter, useHistoryMatchStepper } from '../history/history-search'
import { HistorySourcesPopover } from '../history/history-sources'
import { historySourceGraphTarget, type HistorySource } from '../history/history-sources-model'
import { MaximizedHistory } from '../history/maximized-history'
import { useHistoryGraph } from '../history/use-history-graph'
import { openChangeDiff } from '../open-change-diff'
import { GitBar, GitNotice } from '../parts/bar'
import { GitIconButton } from '../parts/button'
import { cappedCount } from '../parts/capped-count'
import { EMPTY_LIST_SELECTION, type ListSelectionState } from '../parts/list-selection'
import { pushRefused } from '../sync'
import { useBranches, useChanges, useStashes } from '../use-git-data'
import { ChangesMoreItems } from './changes-more-menu'
import { ChangesPage } from './changes-page'
import { useChangesViewPrefs } from './changes-view-prefs'
import { CommitBox, type CommitBoxHandle } from './commit-box'
import { committable, followChanges } from './commit-selection'
import { MaximizedChanges } from './maximized-changes'
import { MaximizedPullRequest } from './maximized-pr'
import {
  DEFAULT_HISTORY_SORT,
  useMaximizedGitPrefs,
  type HistoryTableSort,
} from './maximized-prefs'
import { MaximizedToolbar } from './maximized-toolbar'
import { openGitPane } from './open-pane'
import { PaneHeader, type PaneRepoContext } from './pane-header'
import { RefusedPush, SyncButton } from './pane-sync'
import { prPageHasPrimaryAction } from './pr-data'
import { PrHeaderTools, PullRequestPage } from './pr-page'
import { formatDeepScanProgress, notifyDeepScanResult } from './repo-discovery'
import { useSessionTouchedPaths } from './session-changes'
import { GitTitleMenu } from './title-menu'

const MAX_SAVED_SELECTIONS = 24
const savedHistorySelection = new Map<string, ListSelectionState>()
const savedChanges = new Map<string, ChangeSelection>()

/** Keep only the identity, never stale file metadata from a previous listing. */
function changeTarget(file: ChangedFile | null): ChangeSelection | null {
  return file && { path: file.path, status: file.status }
}

/** Limit each view's selections independently, keeping recently used panels. */
function saveSelection<T>(cache: Map<string, T>, key: string, value: T | null): void {
  cache.delete(key)
  if (value === null) return
  cache.set(key, value)
  if (cache.size > MAX_SAVED_SELECTIONS) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

/**
 * The side panel's Git pane: a header with the branch and how it stands to its remote, and three
 * pages: working tree changes with commit box, history (graph + commits) and pull request.
 */
export default function GitPane({
  panel,
  projectPath,
  maximized = false,
}: {
  panel: string
  projectPath: string
  maximized?: boolean
}) {
  const { t } = useTranslation('git')
  const projects = useProjectsStore((s) => s.projects)
  const sessionId = panelSession(panel)
  const session = useSessionsStore((s) => (sessionId ? s.byId[sessionId] : undefined))
  const taskWorktree =
    session?.worktree &&
    session.worktree.repositories &&
    session.worktree.repositories.length > 0 &&
    session.worktree.state !== 'removed' &&
    session.worktree.state !== 'gone'
      ? session.worktree
      : null
  const worktreeRoot = taskWorktree?.path ?? null
  const projectOwner = usePanelProjectOwner(panel)

  const ownerProject = useMemo(
    () =>
      findProjectForRepoPath(
        projects,
        taskWorktree ? (session?.projectOwner ?? session?.projectPath ?? projectPath) : projectPath,
        projectOwner,
      ),
    [
      projects,
      taskWorktree,
      session?.projectOwner,
      session?.projectPath,
      projectPath,
      projectOwner,
    ],
  )
  const ownerPath = ownerProject?.path ?? null
  const summaryKey = worktreeRoot ?? ownerPath
  const summaries = useGitStore((s) => (summaryKey ? s.repositories[summaryKey] : undefined))
  const reposLoading = useGitStore((s) =>
    summaryKey ? !!s.repositoriesLoading[summaryKey] : false,
  )
  const selectedRepo = useGitStore((s) => (summaryKey ? s.selectedRepo[summaryKey] : undefined))
  const statusMap = useGitStore((s) => s.status)

  const worktreeItems = useMemo<MergedRepositoryItem[]>(() => {
    if (!taskWorktree?.repositories) return []
    const summaryByKey = new Map(
      (summaries ?? []).map((item) => [normalizeRepoPathKey(item.root), item]),
    )
    const statusByKey = new Map(
      Object.entries(statusMap).map(([key, value]) => [normalizeRepoPathKey(key), value]),
    )
    const cwd = taskWorktree.cwd ?? taskWorktree.path
    return taskWorktree.repositories.map((entry) => {
      const key = normalizeRepoPathKey(entry.path)
      const summary = summaryByKey.get(key)
      const live = statusByKey.get(key)
      const liveReady = !!live?.repo
      const projectMeta = ownerProject?.repositories?.find((item) =>
        sameRepoPath(item.path, entry.repo),
      )
      const source = projectMeta?.source ?? summary?.source ?? 'discovered'
      return {
        root: entry.path,
        name: projectMeta?.name ?? summary?.name ?? repoPathBasename(entry.repo),
        source,
        location: ownerProject
          ? formatRepoLocation(entry.repo, source, ownerProject.path)
          : { kind: 'relative', text: '' },
        branch: liveReady
          ? (live.head.branch ?? (live.head.detached ? (live.head.oid?.slice(0, 7) ?? null) : null))
          : taskRepositoryBranch(summary, taskWorktree.branch),
        upstream: liveReady ? (live.upstream?.name ?? null) : (summary?.upstream ?? null),
        ahead: liveReady ? (live.upstream?.ahead ?? 0) : (summary?.ahead ?? 0),
        behind: liveReady ? (live.upstream?.behind ?? 0) : (summary?.behind ?? 0),
        changed: liveReady ? statusChangedCount(live) : (summary?.changed ?? 0),
        github: liveReady ? (live.remote?.github ?? null) : (summary?.github ?? null),
        missing: false,
        failed: !liveReady && !!summary?.failed,
        isSessionRepo: isPathWithinRepo(cwd, entry.path),
      }
    })
  }, [taskWorktree, summaries, statusMap, ownerProject])

  const addableWorktreeRepos = useMemo(() => {
    if (!taskWorktree?.repositories || !ownerProject?.repositories) return []
    return ownerProject.repositories
      .filter(
        (repo) =>
          repo.git &&
          !repo.missing &&
          !taskWorktree.repositories!.some((existing) => sameRepoPath(existing.repo, repo.path)),
      )
      .map((repo) => {
        const loc = formatRepoLocation(repo.path, repo.source, ownerProject.path)
        return {
          path: repo.path,
          name: repo.name || repoPathBasename(repo.path),
          locationText: loc.kind === 'root' ? t('repos.projectRoot') : loc.text,
        }
      })
  }, [taskWorktree, ownerProject, t])

  const multiOrNonRoot = !taskWorktree && !!ownerProject && !isSingleRootRepoProject(ownerProject)
  const activeRepoRoot = useMemo(() => {
    if (taskWorktree && worktreeItems.length > 0) {
      if (selectedRepo) {
        const picked = worktreeItems.find((item) => sameRepoPath(item.root, selectedRepo))
        if (picked) return picked.root
      }
      const cwdMatch = worktreeItems.find((item) => item.isSessionRepo)
      return cwdMatch?.root ?? worktreeItems[0]!.root
    }
    if (!multiOrNonRoot || !ownerProject) return projectPath
    return resolveActiveRepository({
      project: ownerProject,
      summaries,
      sessionFolder: projectPath,
      selectedRepo,
    })
  }, [
    taskWorktree,
    worktreeItems,
    multiOrNonRoot,
    ownerProject,
    projectPath,
    summaries,
    selectedRepo,
  ])

  const repoItems = useMemo(() => {
    if (taskWorktree) return worktreeItems
    if (!multiOrNonRoot || !ownerProject) return []
    return mergeRepositoryItems(ownerProject, summaries, statusMap, projectPath)
  }, [taskWorktree, worktreeItems, multiOrNonRoot, ownerProject, summaries, statusMap, projectPath])

  const isSingleWorktreeSession =
    !taskWorktree &&
    multiOrNonRoot &&
    activeRepoRoot !== null &&
    !repoItems.some((item) => sameRepoPath(item.root, activeRepoRoot))

  const repoContext = useMemo<PaneRepoContext | null>(() => {
    if (taskWorktree && worktreeRoot && session && activeRepoRoot && worktreeItems.length > 0) {
      return {
        projectPath: worktreeRoot,
        activeRepoRoot,
        items: worktreeItems,
        interactive: worktreeItems.length > 1 || addableWorktreeRepos.length > 0,
        addableRepos: addableWorktreeRepos,
        onAddRepo: async (repositoryPath: string) => {
          try {
            const updated = await host('worktrees.addRepository', {
              sessionId: session.id,
              repositoryPath,
            })
            useSessionsStore.getState().upsert({ ...session, worktree: updated })
            const added = updated.repositories?.find((entry) =>
              sameRepoPath(entry.repo, repositoryPath),
            )
            if (added) {
              selectProjectRepository(worktreeRoot, added.path)
              refreshGitProject(added.path)
            }
            void loadProjectRepositories(worktreeRoot, { force: true }).catch(() => {})
            const repoName =
              addableWorktreeRepos.find((r) => sameRepoPath(r.path, repositoryPath))?.name ??
              repoPathBasename(repositoryPath)
            toast(t('repos.addedToWorktree', { name: repoName }), undefined, { tone: 'success' })
          } catch (error) {
            toast(errorMessage(error), undefined, { tone: 'warning' })
          }
        },
        onRescan: async () => {
          await loadProjectRepositories(worktreeRoot, { force: true })
        },
      }
    }
    if (!multiOrNonRoot || !ownerProject || !activeRepoRoot || isSingleWorktreeSession) return null
    if (repoItems.length === 0) return null
    return {
      projectPath: ownerProject.path,
      activeRepoRoot,
      items: repoItems,
      interactive: true,
      canDiscover: true,
    }
  }, [
    taskWorktree,
    worktreeRoot,
    session,
    activeRepoRoot,
    worktreeItems,
    addableWorktreeRepos,
    multiOrNonRoot,
    ownerProject,
    isSingleWorktreeSession,
    repoItems,
    t,
  ])

  const status = activeRepoRoot ? statusMap[activeRepoRoot] : undefined
  const pr = useGitStore((s) => (activeRepoRoot ? (s.currentPr[activeRepoRoot] ?? null) : null))
  const hostId = hostOfPath(activeRepoRoot ?? projectPath)
  const gh = useGitStore((s) => ghStateOf(s, hostId))
  const glab = useGitStore((s) => glabStateOf(s, hostId, status?.remote?.gitlab))
  const isGitLab = !status?.remote?.github && !!status?.remote?.gitlab
  const tab = useGitStore((s) => s.paneTab[panel] ?? 'changes')
  const failed = useGitStore((s) => (activeRepoRoot ? (s.failed[activeRepoRoot] ?? null) : null))
  const commitBoxRef = useRef<CommitBoxHandle>(null)
  const maxSearchInputRef = useRef<HTMLInputElement>(null)
  const historyScrollTopRef = useRef<Record<string, number>>({})
  const visitedNarrowHistoryRef = useRef(false)
  const autoOpenedMaxHistoryRef = useRef(false)
  const [historySelected, setHistorySelected] = useState<{
    key: string
    state: ListSelectionState
  }>({
    key: '',
    state: EMPTY_LIST_SELECTION,
  })
  const [customHistorySource, setCustomHistorySource] = useState<{
    repo: string
    source: HistorySource
  } | null>(null)
  const [historySort, setHistorySort] = useState<HistoryTableSort>(DEFAULT_HISTORY_SORT)
  const [historyLeftFolded, setHistoryLeftFolded] = useState(false)
  const [historyCompactSearch, setHistoryCompactSearch] = useState(false)
  const [rescanning, setRescanning] = useState(false)
  const [deepScanPending, setDeepScanPending] = useState(false)
  const [cancellingDeepScan, setCancellingDeepScan] = useState(false)
  const [pickingFolder, setPickingFolder] = useState(false)
  const [browsingRemote, setBrowsingRemote] = useState(false)
  const deepScanProgress = useGitStore((s) => (ownerPath ? (s.deepScan[ownerPath] ?? null) : null))
  const isDeepScanning = deepScanPending || deepScanProgress !== null
  const ownerRemoteHostId = ownerPath ? hostOfPath(ownerPath) : null
  const repo = !!status?.repo
  const changesPath = status?.projectPath ?? activeRepoRoot ?? ''
  const changes = useChanges(changesPath, repo)
  const stashes = useStashes(
    changesPath,
    repo && (tab === 'changes' || (maximized && tab === 'history')),
  )
  const branchesRefreshKey = `${status?.head.branch ?? ''}:${status?.head.oid ?? ''}:${status?.lastFetchedAt ?? 0}`
  const branches = useBranches(
    changesPath,
    repo && maximized && tab === 'history',
    branchesRefreshKey,
  )
  const viewPrefs = useChangesViewPrefs()
  const maximizedPrefs = useMaximizedGitPrefs()
  const sessionTouchedPaths = useSessionTouchedPaths(
    sessionId,
    status?.repo?.root ?? changesPath,
    projectPath,
  )
  const [historyScope, setHistoryScope] = useHistoryScope()

  const changeKey = status?.repo ? `${panel}\0${status.repo.root}` : null
  const [choice, setChoice] = useState<{ key: string; file: ChangeSelection | null } | null>(null)
  const remembered =
    choice?.key === changeKey ? choice.file : changeKey && savedChanges.get(changeKey)
  const activeSelectedChange = useMemo(() => {
    if (!remembered || !changes.data) return null
    const { path, status } = remembered
    return (
      changes.data.find((file) => file.path === path && file.status === status) ??
      changes.data.find((file) => file.path === path) ??
      null
    )
  }, [changes.data, remembered])
  // Only a successful refresh can invalidate the path or replace its status.
  const loaded = changes.data !== null && changes.error === null
  if (choice && choice.key !== changeKey) setChoice(null)
  else if (choice && loaded && choice.file?.status !== activeSelectedChange?.status) {
    setChoice({ key: choice.key, file: changeTarget(activeSelectedChange) })
  }
  useEffect(() => {
    if (changeKey && loaded)
      saveSelection(savedChanges, changeKey, changeTarget(activeSelectedChange))
  }, [changeKey, loaded, activeSelectedChange])

  const historySelectionKey = `${panel}\0${changesPath}`
  const historySelection =
    historySelected.key === historySelectionKey
      ? historySelected.state
      : (savedHistorySelection.get(historySelectionKey) ?? EMPTY_LIST_SELECTION)

  // Default maximized History to All branches when entered fresh, while preserving narrow scope
  // and loaded pages when maximizing from an already-visited narrow History tab.
  useEffect(() => {
    if (tab !== 'history') return
    if (!maximized) {
      visitedNarrowHistoryRef.current = true
      return
    }
    if (!visitedNarrowHistoryRef.current && !autoOpenedMaxHistoryRef.current) {
      autoOpenedMaxHistoryRef.current = true
      if (historyScope !== 'all' && historySelection.selected.size === 0) {
        setHistoryScope('all')
      }
    }
  }, [historyScope, historySelection.selected.size, maximized, setHistoryScope, tab])

  const headBranch = status?.head.branch ?? null
  const effectiveHistorySource = useMemo<HistorySource>(() => {
    if (maximized && customHistorySource && customHistorySource.repo === changesPath) {
      return customHistorySource.source
    }
    if (historyScope === 'branch' && headBranch) {
      return { kind: 'local', name: headBranch }
    }
    return { kind: 'all' }
  }, [changesPath, customHistorySource, headBranch, historyScope, maximized])

  const graphTarget = useMemo(() => {
    if (!maximized || !status) return { scope: historyScope, ref: null as string | null }
    return historySourceGraphTarget(effectiveHistorySource, status, historyScope)
  }, [effectiveHistorySource, historyScope, maximized, status])

  // Keep stats stable across maximize <-> restore so toggling layout never drops loaded commits.
  const wantsCommitStats = maximizedPrefs.visibleColumns.includes('changes')

  const baseHistoryGraph = useHistoryGraph({
    projectPath: changesPath,
    scope: graphTarget.scope,
    ref: graphTarget.ref,
    maxColumns: maximized ? undefined : HISTORY_GRAPH_MAX_SIDE_LANES,
    stats: wantsCommitStats,
    status,
    enabled: repo && tab === 'history',
  })
  const historyFilter = useHistoryFilter(changesPath, baseHistoryGraph.commits)
  const activeFilterKey = branchGraphFilterKey(historyFilter.filter)
  const filteredHistoryGraph = useHistoryGraph({
    projectPath: changesPath,
    scope: graphTarget.scope,
    ref: graphTarget.ref,
    maxColumns: maximized ? undefined : HISTORY_GRAPH_MAX_SIDE_LANES,
    stats: wantsCommitStats,
    status,
    filter: historyFilter.filter,
    enabled: repo && tab === 'history' && historyFilter.filter !== null,
  })

  const isGitHubRepo = Boolean(
    status?.remote?.github || (status?.push?.kind === 'remote' && status.push.github),
  )
  const historyEmpty =
    status?.head.oid === null ||
    (!historyFilter.hasActiveFilter &&
      baseHistoryGraph.loaded &&
      baseHistoryGraph.commits.length === 0)
  const historySearchOpen =
    !maximized &&
    tab === 'history' &&
    !historyEmpty &&
    (historyFilter.open || historyFilter.hasActiveFilter)

  const sideFilterActive = !maximized && historyFilter.filter !== null
  const sideMatchStepper = useHistoryMatchStepper(
    baseHistoryGraph.commits,
    filteredHistoryGraph.commits,
    filteredHistoryGraph.hasMore,
    sideFilterActive && filteredHistoryGraph.loaded && !filteredHistoryGraph.stopped,
  )

  const sideFilterStatus: 'searching' | 'stopped' | 'no-matches' | null = !sideFilterActive
    ? null
    : filteredHistoryGraph.stopped
      ? 'stopped'
      : (filteredHistoryGraph.slowLoading ||
            (filteredHistoryGraph.loading && filteredHistoryGraph.hasPickaxe)) &&
          filteredHistoryGraph.commits.length === 0
        ? 'searching'
        : filteredHistoryGraph.loaded &&
            !filteredHistoryGraph.loading &&
            filteredHistoryGraph.commits.length === 0 &&
            !filteredHistoryGraph.error
          ? 'no-matches'
          : null

  const sideDirectMatches =
    sideFilterActive &&
    sideFilterStatus === null &&
    filteredHistoryGraph.loaded &&
    filteredHistoryGraph.commits.length > 0 &&
    sideMatchStepper.matchedOids.length === 0

  const sideHistoryGraph =
    sideFilterActive && (filteredHistoryGraph.error || sideDirectMatches)
      ? filteredHistoryGraph
      : baseHistoryGraph

  const sideFadeMatchOids =
    sideFilterActive &&
    sideFilterStatus === null &&
    !sideDirectMatches &&
    filteredHistoryGraph.loaded &&
    !filteredHistoryGraph.error
      ? sideMatchStepper.matchedOidSet
      : null

  const sideMatchCounter =
    !sideFilterActive || sideFilterStatus !== null || !filteredHistoryGraph.loaded
      ? null
      : sideMatchStepper.matchedOids.length > 0
        ? `${sideMatchStepper.activeMatchPosition + 1} / ${sideMatchStepper.matchedOids.length}${sideMatchStepper.hasMoreMatches ? '+' : ''}`
        : sideDirectMatches
          ? `${filteredHistoryGraph.commits.length}${filteredHistoryGraph.hasMore ? '+' : ''}`
          : null

  const activeMaximizedGraph =
    historyFilter.filter !== null ? filteredHistoryGraph : baseHistoryGraph

  const historyScrollKey = `${changesPath}\0${graphTarget.scope}\0${graphTarget.ref ?? ''}`
  const getInitialHistoryScrollTop = useCallback(
    () => historyScrollTopRef.current[historyScrollKey] ?? 0,
    [historyScrollKey],
  )

  const filesRefreshTick = useFilesStore((s) => s.refreshTick[changesPath] ?? 0)
  // Files left out of the commit stay left out while they are staged, unstaged or renamed.
  useEffect(() => {
    if (!changes.data || changes.error !== null) return
    const current = useGitStore.getState().leftOut[changesPath]
    const next = current ? followChanges(changes.data, current) : []
    if (current && next !== current) setLeftOut(changesPath, [...next])
    prunePartialSelections(changesPath, changes.data, next)
    void reconcilePartialSelections(changesPath, changes.data)
  }, [changes, changesPath, filesRefreshTick])

  // Load multi-repo summaries on demand when opening a task-folder worktree or multi-repo project.
  const shouldLoadSummaries =
    !!worktreeRoot || (!!ownerProject && needsRepositorySummaries(ownerProject))
  useEffect(() => {
    if (summaryKey && shouldLoadSummaries) return showRepositories(summaryKey)
  }, [summaryKey, shouldLoadSummaries])

  // Opening the pane shows the active repository as it is now, not as the last watch event left it.
  useEffect(() => {
    if (activeRepoRoot) refreshGitProject(activeRepoRoot)
  }, [activeRepoRoot])

  const handOff = (text: string): void => {
    emitAppEvent({ kind: 'insert-into-composer', sessionId, text })
  }
  const files = changes.data
  const tickable = files ? committable(files).length : 0
  const hasConflicts =
    (status?.changes.conflicted ?? 0) > 0 ||
    (files?.some((file) => file.status === 'conflicted') ?? false)
  // The list stops at its limit, so what lies past it is counted by the status.
  const count = status
    ? files && files.length < GIT_CHANGES_LIMIT
      ? files.length
      : changedFileCount(status.changes)
    : 0
  const refused = !!status && pushRefused(status, failed)
  const askToRebase = (): void => {
    const text = status && handOffText('handOffRebase', status, pr, files, t)
    if (text) handOff(text)
  }
  const focusCommit = useCallback(() => {
    commitBoxRef.current?.focus()
  }, [])
  const handleSelectFile = useCallback(
    (file: ChangedFile | null) => {
      if (!changeKey) return
      // Opening a preview can unmount the pane before the next effect runs.
      const target = changeTarget(file)
      saveSelection(savedChanges, changeKey, target)
      setChoice({ key: changeKey, file: target })
    },
    [changeKey],
  )
  const handleHistorySelectionChange = useCallback(
    (state: ListSelectionState) => {
      saveSelection(savedHistorySelection, historySelectionKey, state.selected.size ? state : null)
      setHistorySelected({ key: historySelectionKey, state })
    },
    [historySelectionKey],
  )
  const handleHistoryScrollTopChange = useCallback(
    (scrollTop: number) => {
      historyScrollTopRef.current[historyScrollKey] = scrollTop
    },
    [historyScrollKey],
  )
  const handleSelectHistorySource = useCallback(
    (source: HistorySource) => {
      if (source.kind === 'all') {
        setCustomHistorySource(null)
        setHistoryScope('all')
        return
      }
      if (source.kind === 'local' && headBranch && source.name === headBranch) {
        setCustomHistorySource(null)
        setHistoryScope('branch')
        return
      }
      setCustomHistorySource({ repo: changesPath, source })
      if (historyScope !== 'all') setHistoryScope('all')
    },
    [changesPath, headBranch, historyScope, setHistoryScope],
  )
  const handleFocusMaximizedSearch = useCallback(() => {
    const input = maxSearchInputRef.current
    if (input) {
      input.focus()
      input.select()
      return
    }
    const trigger = document.querySelector<HTMLButtonElement>('[data-git-maximized-search-btn]')
    trigger?.click()
  }, [])
  const handleCompareAll = (): void => {
    if (!status || !files || files.length === 0) return
    const target = activeSelectedChange ?? files[0]!
    const isSubRepo = !sameRepoPath(status.projectPath, projectPath)
    openChangeDiff(status, target, null, {
      preview: true,
      fromPanel: true,
      ...(isSubRepo ? { panelProjectPath: projectPath } : {}),
    })
  }
  const handlePaneKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!status?.repo) return
    if (
      event.defaultPrevented ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      isShortcutRecordingActive()
    ) {
      return
    }
    const target = event.target as HTMLElement | null
    if (
      target &&
      (target.tagName === 'INPUT' ||
        target.tagName === 'TEXTAREA' ||
        target.tagName === 'SELECT' ||
        target.isContentEditable)
    ) {
      return
    }
    const overrides = useSettingsStore.getState().settings.shortcuts?.overrides
    const action: 'commit' | 'push' | null = matchesShortcutEvent(
      event.nativeEvent,
      resolveShortcut('gitCommitAndPush', overrides),
      platform,
    )
      ? 'push'
      : matchesShortcutEvent(event.nativeEvent, resolveShortcut('gitCommit', overrides), platform)
        ? 'commit'
        : null
    if (!action) return
    if (tab === 'changes' && !hasConflicts && tickable > 0) {
      event.preventDefault()
      commitBoxRef.current?.submit(action)
      return
    }
    if (!hasConflicts && count > 0 && !useGitStore.getState().running[status.projectPath]) {
      const plan = planCommitActions({
        status,
        pr,
        gh,
        glab,
        remembered: getCommitAction(status.projectPath),
      })
      if (plan.items[action].enabled) {
        event.preventDefault()
        openGitPane(projectPath, {
          tab: 'changes',
          commit: { only: null, action },
          panel,
          repoRoot: status.projectPath,
        })
      }
    }
  }

  const handleEmptyRescan = async (): Promise<void> => {
    if (!ownerPath || rescanning || isDeepScanning) return
    setRescanning(true)
    try {
      await rescanProjectRepositories(ownerPath)
    } catch {
      // Failure is recorded in the store.
    } finally {
      setRescanning(false)
    }
  }

  const handleEmptyDeepScan = async (): Promise<void> => {
    if (!ownerPath || isDeepScanning) return
    setDeepScanPending(true)
    setCancellingDeepScan(false)
    try {
      const result = await deepScanProjectRepositories(ownerPath)
      notifyDeepScanResult(t, result)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setDeepScanPending(false)
      setCancellingDeepScan(false)
    }
  }

  const handleEmptyCancelDeepScan = async (): Promise<void> => {
    if (!ownerPath || !isDeepScanning || cancellingDeepScan) return
    setCancellingDeepScan(true)
    try {
      await cancelProjectDeepScan(ownerPath)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
      setCancellingDeepScan(false)
    }
  }

  const addEmptyChosenFolder = async (folderPath: string): Promise<void> => {
    if (!ownerPath) return
    setPickingFolder(true)
    try {
      const result = await addProjectRepository(ownerPath, folderPath)
      if (!result.alreadyPresent) {
        toast(
          t('repos.folderAdded', { name: repoPathBasename(result.repositoryPath) }),
          undefined,
          { tone: 'success' },
        )
      }
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setPickingFolder(false)
    }
  }

  const handleEmptyChooseFolder = async (): Promise<void> => {
    if (!ownerPath || pickingFolder) return
    if (ownerRemoteHostId !== null) {
      setBrowsingRemote(true)
      return
    }
    setPickingFolder(true)
    try {
      const picked = await window.kettu.dialogs.chooseRepository(hostPath(ownerPath))
      if (!picked) return
      await addEmptyChosenFolder(picked)
    } catch (error) {
      toast(errorMessage(error), undefined, { tone: 'warning' })
    } finally {
      setPickingFolder(false)
    }
  }

  const emptyProgressText = deepScanProgress
    ? formatDeepScanProgress(t, deepScanProgress)
    : t('repos.deepSearching', { scanned: 0, max: 500 })

  const body =
    activeRepoRoot === null ? (
      reposLoading ? (
        <Loading />
      ) : (
        <PaneEmpty
          icon={<PaneIcon icon={Layers01Icon} size={20} />}
          title={t('repos.emptyTitle')}
          text={t('repos.emptyText', {
            name: ownerProject?.name ?? repoPathBasename(projectPath),
          })}
        >
          {ownerPath &&
            (isDeepScanning ? (
              <div className="mt-3 flex flex-col items-center gap-2">
                <div className="flex items-center gap-2 text-small text-secondary tabular">
                  <TurnDots phase="working" className="size-3.5" />
                  <span>{emptyProgressText}</span>
                </div>
                <Button
                  variant="outline"
                  size="sm"
                  data-empty-cancel-deep-scan=""
                  disabled={cancellingDeepScan}
                  onClick={() => void handleEmptyCancelDeepScan()}
                  className="gap-1.5"
                >
                  <Glyph icon={Cancel01Icon} size={13} />
                  {t('repos.cancelSearch')}
                </Button>
              </div>
            ) : (
              <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  data-empty-deep-scan=""
                  disabled={rescanning || pickingFolder}
                  onClick={() => void handleEmptyDeepScan()}
                  className="gap-1.5"
                >
                  <Glyph icon={Search01Icon} size={13} />
                  {t('repos.deepSearch')}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  data-empty-choose-folder=""
                  disabled={rescanning || pickingFolder}
                  onClick={() => void handleEmptyChooseFolder()}
                  className="gap-1.5"
                >
                  {pickingFolder ? (
                    <TurnDots phase="working" className="size-3.5" />
                  ) : (
                    <Glyph icon={FolderAddIcon} size={13} />
                  )}
                  {t('repos.chooseFolder')}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  data-empty-rescan=""
                  disabled={rescanning || pickingFolder}
                  onClick={() => void handleEmptyRescan()}
                  className="gap-1.5"
                >
                  {rescanning ? (
                    <TurnDots phase="working" className="size-3.5" />
                  ) : (
                    <Glyph icon={RefreshIcon} size={13} />
                  )}
                  {t('repos.rescan')}
                </Button>
              </div>
            ))}
        </PaneEmpty>
      )
    ) : !status ? (
      <Loading />
    ) : !status.repo ? (
      <PaneEmpty
        icon={<PaneIcon icon={GitCompareIcon} size={20} />}
        title={t('pane.notRepoTitle')}
        text={t('pane.notRepoText')}
      />
    ) : null

  return (
    <LinkSessionContext value={sessionId}>
      <PaneBody data-git-pane={activeRepoRoot ?? projectPath} onKeyDown={handlePaneKeyDown}>
        {body || !status ? (
          <>
            <TitlePlace>
              <TabName icon={<Glyph icon={GitBranchIcon} size={15} />} name="Git" />
            </TitlePlace>
            <div className="kp-body">{body}</div>
          </>
        ) : (
          <Tabs
            value={tab}
            onValueChange={(next) => {
              const nextTab = next as GitPaneTab
              if (nextTab !== 'history' && !maximized && historyFilter.open) {
                historyFilter.closeSearch()
              }
              setGitPaneTab(panel, nextTab)
            }}
            className="min-h-0 flex-1 gap-0"
          >
            {maximized ? (
              <MaximizedToolbar
                status={status}
                repo={repoContext}
                gh={gh}
                tabs={
                  <TabsList className="kg-tabs">
                    <TabsTrigger value="changes" className="flex-none">
                      {t('pane.tab.changes')}
                      {count > 0 && (
                        <span className="text-tertiary tabular">
                          {cappedCount(count, GIT_CHANGES_LIMIT)}
                        </span>
                      )}
                    </TabsTrigger>
                    <TabsTrigger value="history" className="flex-none">
                      {t('pane.tab.history')}
                    </TabsTrigger>
                    <TabsTrigger value="pr" className="flex-none">
                      {t(isGitLab ? 'pane.tab.mr' : 'pane.tab.pr')}
                    </TabsTrigger>
                  </TabsList>
                }
                leadingTools={
                  tab === 'history' && historyLeftFolded && !historyEmpty ? (
                    <HistorySourcesPopover
                      status={status}
                      branchList={branches.data}
                      stashes={stashes.data ?? []}
                      selected={effectiveHistorySource}
                      onSelect={handleSelectHistorySource}
                      onStashChanged={stashes.refresh}
                    />
                  ) : null
                }
                trailingTools={
                  tab === 'history' && !historyEmpty ? (
                    <HistoryFilterField
                      projectPath={changesPath}
                      isGitHubRepo={isGitHubRepo}
                      filter={historyFilter}
                      variant="toolbar"
                      compact={historyCompactSearch}
                      searching={filteredHistoryGraph.loading || filteredHistoryGraph.loadingMore}
                      inputRef={maxSearchInputRef}
                    />
                  ) : tab === 'pr' ? (
                    <PrHeaderTools status={status} pr={pr} gh={gh} />
                  ) : null
                }
                more={
                  tab === 'changes' ? (
                    <ChangesMoreItems
                      status={status}
                      files={files}
                      changesError={changes.error}
                      stashes={stashes.data ?? []}
                      prefs={viewPrefs}
                      onStashDone={stashes.refresh}
                    />
                  ) : null
                }
              />
            ) : (
              <PaneHeader
                status={status}
                panel={panel}
                repo={repoContext}
                sync={
                  !refused && (
                    <SyncButton
                      status={status}
                      gh={gh}
                      primary={
                        tab === 'history' ||
                        (tab === 'changes' && files !== null && count === 0) ||
                        (tab === 'pr' && !prPageHasPrimaryAction(status, pr, gh, glab))
                      }
                      onRebase={askToRebase}
                    />
                  )
                }
                tabs={
                  historySearchOpen ? (
                    <HistoryFilterField
                      projectPath={changesPath}
                      isGitHubRepo={isGitHubRepo}
                      filter={historyFilter}
                      variant="panel"
                      autoFocus
                      searching={filteredHistoryGraph.loading || filteredHistoryGraph.loadingMore}
                      matchCounter={sideMatchCounter}
                      showMatchNav={sideMatchStepper.matchedOids.length > 0}
                      hasMatches={sideMatchStepper.matchedOids.length > 0}
                      onPrevMatch={sideMatchStepper.prevMatch}
                      onNextMatch={sideMatchStepper.nextMatch}
                      onCloseSearch={historyFilter.closeSearch}
                    />
                  ) : (
                    <TabsList className="kg-tabs">
                      <TabsTrigger value="changes" className="flex-none">
                        {t('pane.tab.changes')}
                        {count > 0 && (
                          <span className="text-tertiary tabular">
                            {cappedCount(count, GIT_CHANGES_LIMIT)}
                          </span>
                        )}
                      </TabsTrigger>
                      <TabsTrigger value="history" className="flex-none">
                        {t('pane.tab.history')}
                      </TabsTrigger>
                      <TabsTrigger value="pr" className="flex-none">
                        {t(isGitLab ? 'pane.tab.mr' : 'pane.tab.pr')}
                      </TabsTrigger>
                    </TabsList>
                  )
                }
                tools={
                  tab === 'changes' ? (
                    count > 0 && (
                      <GitIconButton
                        icon={GitCompareIcon}
                        label={t('pane.changes.compareAll')}
                        disabled={!files || files.length === 0}
                        onClick={handleCompareAll}
                      />
                    )
                  ) : tab === 'history' && !historySearchOpen && !historyEmpty ? (
                    <div className="flex h-(--control-height) items-center gap-0.5">
                      <HistoryScopePicker scope={historyScope} onScopeChange={setHistoryScope} />
                      <HistorySearchButton onClick={historyFilter.openSearch} />
                    </div>
                  ) : tab === 'pr' ? (
                    <PrHeaderTools status={status} pr={pr} gh={gh} />
                  ) : null
                }
                more={
                  tab === 'changes' ? (
                    <ChangesMoreItems
                      status={status}
                      files={files}
                      changesError={changes.error}
                      stashes={stashes.data ?? []}
                      prefs={viewPrefs}
                      onStashDone={stashes.refresh}
                    />
                  ) : null
                }
              />
            )}
            <GitTitleMenu
              status={status}
              page={tab}
              files={files}
              changesError={changes.error}
              stashes={stashes.data ?? []}
              prefs={viewPrefs}
              fetches={!maximized}
              onStashDone={stashes.refresh}
              onCompareAll={handleCompareAll}
            />
            {refused && <RefusedPush status={status} onRebase={askToRebase} />}
            {status.stale && <GitNotice tone="warn">{t('pane.stale')}</GitNotice>}
            {/* A change beside its list keeps a bar of its own, also in Git's window. */}
            <PaneTitleContext value={null}>
              <div className="flex min-h-0 flex-1 flex-col">
                <TabsContent value="changes" className={CHANGES_PAGE}>
                  {maximized ? (
                    <MaximizedChanges
                      key={changeKey}
                      panel={panel}
                      panelProjectPath={projectPath}
                      sessionId={sessionId}
                      status={status}
                      changes={changes}
                      viewPrefs={viewPrefs}
                      maximizedPrefs={maximizedPrefs}
                      sessionTouchedPaths={sessionTouchedPaths}
                      selectedFile={activeSelectedChange}
                      onSelectFile={handleSelectFile}
                      commitBoxRef={commitBoxRef}
                      focusCommit={focusCommit}
                      onHandOff={handOff}
                    />
                  ) : (
                    <ChangesPage
                      key={changeKey}
                      panel={panel}
                      panelProjectPath={projectPath}
                      sessionId={sessionId}
                      status={status}
                      changes={changes}
                      flat={viewPrefs.flat}
                      groupBySession={viewPrefs.groupBySession}
                      sessionTouchedPaths={sessionTouchedPaths}
                      focusCommit={focusCommit}
                      selectedFilePath={activeSelectedChange?.path ?? null}
                      revealFile={activeSelectedChange}
                      onSelectFile={handleSelectFile}
                      onHandOff={handOff}
                    />
                  )}
                </TabsContent>
                <TabsContent
                  value="history"
                  className="flex min-h-0 flex-1 flex-col overflow-hidden"
                >
                  {maximized ? (
                    <MaximizedHistory
                      status={status}
                      panelProjectPath={projectPath}
                      scope={graphTarget.scope}
                      graph={activeMaximizedGraph}
                      filterKey={activeFilterKey}
                      onClearFilter={historyFilter.clearFilters}
                      prefs={maximizedPrefs}
                      branchList={branches.data}
                      stashes={stashes.data ?? []}
                      source={effectiveHistorySource}
                      onSelectSource={handleSelectHistorySource}
                      onStashChanged={stashes.refresh}
                      sort={historySort}
                      onSortChange={setHistorySort}
                      selection={historySelection}
                      onSelectionChange={handleHistorySelectionChange}
                      getInitialScrollTop={getInitialHistoryScrollTop}
                      onScrollTopChange={handleHistoryScrollTopChange}
                      onOpenChanges={() => setGitPaneTab(panel, 'changes')}
                      onFocusSearch={handleFocusMaximizedSearch}
                      onLeftFoldedChange={setHistoryLeftFolded}
                      onCompactSearchChange={setHistoryCompactSearch}
                    />
                  ) : (
                    <HistoryPage
                      status={status}
                      panelProjectPath={projectPath}
                      scope={historyScope}
                      graph={sideHistoryGraph}
                      searchOpen={historySearchOpen}
                      onOpenSearch={historyFilter.openSearch}
                      onCloseSearch={historyFilter.closeSearch}
                      fadeMatchOids={sideFadeMatchOids}
                      activeMatchOid={sideFadeMatchOids ? sideMatchStepper.activeCommitOid : null}
                      activeMatchPosition={
                        sideFadeMatchOids ? sideMatchStepper.activeMatchPosition : -1
                      }
                      hideGraph={sideDirectMatches}
                      filterStatus={sideFilterStatus}
                      filterHasPickaxe={filteredHistoryGraph.hasPickaxe}
                      onStopFilter={filteredHistoryGraph.stop}
                      onRetryFilter={filteredHistoryGraph.refresh}
                      onClearFilter={historyFilter.clearFilters}
                      selection={historySelection}
                      onSelectionChange={handleHistorySelectionChange}
                      getInitialScrollTop={getInitialHistoryScrollTop}
                      onScrollTopChange={handleHistoryScrollTopChange}
                      onOpenChanges={() => setGitPaneTab(panel, 'changes')}
                    />
                  )}
                </TabsContent>
                <TabsContent value="pr" className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  {maximized ? (
                    <MaximizedPullRequest
                      status={status}
                      pr={pr}
                      gh={gh}
                      glab={glab}
                      files={files}
                      changesError={changes.error}
                      panel={panel}
                      panelProjectPath={projectPath}
                      maximizedPrefs={maximizedPrefs}
                      onHandOff={handOff}
                    />
                  ) : (
                    <PullRequestPage
                      status={status}
                      pr={pr}
                      gh={gh}
                      glab={glab}
                      files={files}
                      changesError={changes.error}
                      panel={panel}
                      panelProjectPath={projectPath}
                      onHandOff={handOff}
                    />
                  )}
                </TabsContent>
                {!maximized && tab === 'changes' && !hasConflicts && tickable > 0 && (
                  <CommitBox
                    key={`commit:${status.projectPath}`}
                    ref={commitBoxRef}
                    status={status}
                    files={files}
                    changesError={changes.error}
                    panel={panel}
                  />
                )}
              </div>
            </PaneTitleContext>
          </Tabs>
        )}
      </PaneBody>
      {ownerRemoteHostId !== null && ownerPath && (
        <HostFolderDialog
          hostId={ownerRemoteHostId}
          initialFolder={hostPath(ownerPath)}
          open={browsingRemote}
          onOpenChange={setBrowsingRemote}
          pickOnly
          onOpened={(openedPath) => {
            setBrowsingRemote(false)
            void addEmptyChosenFolder(openedPath)
          }}
        />
      )}
    </LinkSessionContext>
  )
}

const CHANGES_PAGE = 'flex min-h-0 flex-1 flex-col overflow-hidden'

function Loading() {
  return (
    <div aria-busy="true">
      <GitBar dock="top" className="kg-head">
        <div className="kg-head__top">
          <Skeleton className="h-7 w-44" />
        </div>
        <div className="kg-head__views">
          <Skeleton className="h-7 w-48" />
        </div>
      </GitBar>
      <div className="flex flex-col gap-2.5 px-3.5 pt-3">
        <Skeleton className="h-3 w-56" />
        <Skeleton className="h-3 w-44" />
        <Skeleton className="h-3 w-52" />
      </div>
    </div>
  )
}
