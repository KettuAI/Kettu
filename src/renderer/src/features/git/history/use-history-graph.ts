import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  GIT_GRAPH_DEFAULT_LIMIT,
  changedFileCount,
  type BranchGraphCommit,
  type BranchGraphPage,
  type GitStatus,
} from '@shared/git'
import {
  HISTORY_GRAPH_MAX_SIDE_LANES,
  appendHistoryGraphLayout,
  applyStatusRemoteState,
  computeHeadAncestors,
  computeHistoryGraphLayout,
  createEmptyHistoryGraphLayout,
  type HistoryGraphLayoutState,
  type HistoryScope,
} from '@shared/git-history-graph'
import { errorMessage, host } from '@renderer/lib/host'
import { useGitStore } from '@renderer/stores/git'

const LOAD_MORE_LIMIT = 160

interface HistoryGraphState {
  key: string
  commits: readonly BranchGraphCommit[]
  commitsByOid: ReadonlyMap<string, BranchGraphCommit>
  layout: HistoryGraphLayoutState
  headOid: string | null
  currentBranch: string | null
  detached: boolean
  remotes: readonly string[]
  hasMore: boolean
  nextSkip: number
  loaded: boolean
  loading: boolean
  loadingMore: boolean
  error: string | null
  loadMoreError: string | null
}

function layoutOptionsFor(
  scope: HistoryScope,
  maxColumns: number | undefined,
  wipParentOid: string | null,
  headOid: string | null = null,
) {
  return scope === 'branch'
    ? { linear: true, wipParentOid, headOid }
    : { linear: false, maxColumns, wipParentOid, headOid }
}

function emptyState(
  key: string,
  scope: HistoryScope,
  maxColumns: number | undefined,
): HistoryGraphState {
  return {
    key,
    commits: [],
    commitsByOid: new Map(),
    layout: createEmptyHistoryGraphLayout(layoutOptionsFor(scope, maxColumns, null)),
    headOid: null,
    currentBranch: null,
    detached: false,
    remotes: [],
    hasMore: false,
    nextSkip: 0,
    loaded: false,
    loading: true,
    loadingMore: false,
    error: null,
    loadMoreError: null,
  }
}

function indexCommits(commits: readonly BranchGraphCommit[]): Map<string, BranchGraphCommit> {
  const map = new Map<string, BranchGraphCommit>()
  for (const commit of commits) map.set(commit.oid, commit)
  return map
}

function buildStateFromPage(
  key: string,
  page: BranchGraphPage,
  scope: HistoryScope,
  maxColumns: number | undefined,
  hasChanges: boolean,
): HistoryGraphState {
  const seen = new Set<string>()
  const commits: BranchGraphCommit[] = []
  for (const commit of page.commits) {
    if (seen.has(commit.oid)) continue
    seen.add(commit.oid)
    commits.push(commit)
  }
  const wipParentOid = hasChanges && commits.length > 0 ? page.headOid : null
  const layout = computeHistoryGraphLayout(
    commits,
    layoutOptionsFor(scope, maxColumns, wipParentOid, page.headOid),
  )
  return {
    key,
    commits,
    commitsByOid: indexCommits(commits),
    layout,
    headOid: page.headOid,
    currentBranch: page.currentBranch,
    detached: page.detached,
    remotes: page.remotes ?? [],
    hasMore: page.hasMore,
    nextSkip: page.nextSkip,
    loaded: true,
    loading: false,
    loadingMore: false,
    error: null,
    loadMoreError: null,
  }
}

function appendPage(prev: HistoryGraphState, page: BranchGraphPage): HistoryGraphState {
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
      remotes: page.remotes ?? prev.remotes,
      hasMore: page.hasMore,
      nextSkip: page.nextSkip,
      loadingMore: false,
      loadMoreError: null,
    }
  }

  const nextCommits = prev.commits.concat(added)
  const nextCommitsByOid = new Map(prev.commitsByOid)
  for (const commit of added) nextCommitsByOid.set(commit.oid, commit)
  const nextLayout = appendHistoryGraphLayout(prev.layout, added)

  return {
    ...prev,
    commits: nextCommits,
    commitsByOid: nextCommitsByOid,
    layout: nextLayout,
    headOid: page.headOid,
    currentBranch: page.currentBranch,
    detached: page.detached,
    remotes: page.remotes ?? prev.remotes,
    hasMore: page.hasMore,
    nextSkip: page.nextSkip,
    loadingMore: false,
    loadMoreError: null,
  }
}

export interface UseHistoryGraphOptions {
  projectPath: string
  scope: HistoryScope
  status: GitStatus | undefined
  /** Skips host requests while false (e.g. when another Git pane tab is active). */
  enabled?: boolean
  /** Maximum lanes in `'all'` scope. Defaults to 4 for the side panel; pass undefined for tables. */
  maxColumns?: number
}

export interface HistoryGraphData {
  commits: readonly BranchGraphCommit[]
  commitsByOid: ReadonlyMap<string, BranchGraphCommit>
  layout: HistoryGraphLayoutState
  headOid: string | null
  /** Loaded OIDs reachable from HEAD in `'all'` scope (used to quiet off-branch rows). */
  headAncestors: ReadonlySet<string> | null
  remotes: readonly string[]
  hasMore: boolean
  loaded: boolean
  loading: boolean
  loadingMore: boolean
  error: string | null
  loadMoreError: string | null
  loadMore: () => void
  refresh: () => void
}

/**
 * Loads paginated commit history for `'branch'` (`head: true`) or `'all'` (`head: false`) scope.
 * Updates commit remote-presence dots in place from `GitStatus` after a push without reloading
 * the list, and refreshes silently when HEAD, branch, or fetched remote tips move.
 */
export function useHistoryGraph({
  projectPath,
  scope,
  status,
  enabled = true,
  maxColumns = HISTORY_GRAPH_MAX_SIDE_LANES,
}: UseHistoryGraphOptions): HistoryGraphData {
  const key = `${projectPath}\0${scope}\0${maxColumns ?? 'unbounded'}`
  const hasChanges = status ? changedFileCount(status.changes) > 0 : false
  const hasChangesRef = useRef(hasChanges)
  useLayoutEffect(() => {
    hasChangesRef.current = hasChanges
  }, [hasChanges])

  const [state, setState] = useState<HistoryGraphState>(() => emptyState(key, scope, maxColumns))
  const [reloadTick, setReloadTick] = useState(0)
  const graphRevision = useGitStore((s) => s.graphRevision[projectPath] ?? 0)
  const requestSeq = useRef(0)
  const loadingMoreRef = useRef(false)

  // Changes that require reloading page 0 silently (HEAD/branch moved, or fetch in `all` scope).
  // Pushing keeps HEAD, branch, lastFetchedAt, and behind unchanged, so it never triggers a reload.
  const headOidSig = status?.head.oid ?? null
  const branchSig = status?.head.branch ?? null
  const fetchedInAllSig =
    scope === 'all' ? `${status?.lastFetchedAt ?? 0}:${status?.upstream?.behind ?? 0}` : ''

  useEffect(() => {
    if (!enabled || !projectPath) return
    const seq = ++requestSeq.current
    loadingMoreRef.current = false
    let live = true

    host('git.graph', {
      projectPath,
      limit: GIT_GRAPH_DEFAULT_LIMIT,
      skip: 0,
      head: scope === 'branch',
    }).then(
      (page) => {
        if (!live || requestSeq.current !== seq) return
        setState(buildStateFromPage(key, page, scope, maxColumns, hasChangesRef.current))
      },
      (error: unknown) => {
        if (!live || requestSeq.current !== seq) return
        const message = errorMessage(error)
        setState((prev) =>
          prev.key === key
            ? { ...prev, loaded: true, loading: false, loadingMore: false, error: message }
            : {
                ...emptyState(key, scope, maxColumns),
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
  }, [
    branchSig,
    enabled,
    fetchedInAllSig,
    graphRevision,
    headOidSig,
    key,
    maxColumns,
    projectPath,
    reloadTick,
    scope,
  ])

  const active = useMemo(
    () => (state.key === key ? state : emptyState(key, scope, maxColumns)),
    [key, maxColumns, scope, state],
  )

  // Derive remote presence in place from live GitStatus so pushing flips hollow dots to filled
  // immediately without reloading the commit list or losing scroll / expanded state.
  const commits = useMemo(
    () => (status?.repo ? applyStatusRemoteState(active.commits, status) : active.commits),
    [active.commits, status],
  )

  const commitsByOid = useMemo(
    () => (commits === active.commits ? active.commitsByOid : indexCommits(commits)),
    [active.commits, active.commitsByOid, commits],
  )

  const headAncestors = useMemo(
    () => (scope === 'all' ? computeHeadAncestors(commits, active.headOid) : null),
    [active.headOid, commits, scope],
  )

  // Keep the wip row in sync with working-tree changes without re-fetching commits.
  const layout = useMemo(() => {
    if (!active.loaded || active.commits.length === 0) return active.layout
    const desiredWipParent = hasChanges ? active.headOid : null
    if (
      active.layout.wipParentOid === desiredWipParent &&
      active.layout.headOid === active.headOid
    ) {
      return active.layout
    }
    return computeHistoryGraphLayout(
      active.commits,
      layoutOptionsFor(scope, maxColumns, desiredWipParent, active.headOid),
    )
  }, [active.commits, active.headOid, active.layout, active.loaded, hasChanges, maxColumns, scope])

  const refresh = useCallback(() => {
    loadingMoreRef.current = false
    setState((prev) =>
      prev.key === key
        ? { ...prev, loading: true, error: null, loadMoreError: null }
        : emptyState(key, scope, maxColumns),
    )
    setReloadTick((n) => n + 1)
  }, [key, maxColumns, scope])

  const loadMore = useCallback(() => {
    if (
      !enabled ||
      !projectPath ||
      loadingMoreRef.current ||
      active.loading ||
      !active.hasMore ||
      active.key !== key
    ) {
      return
    }
    const seq = requestSeq.current
    const skip = active.nextSkip
    loadingMoreRef.current = true
    setState((prev) =>
      prev.key === key ? { ...prev, loadingMore: true, loadMoreError: null } : prev,
    )

    host('git.graph', {
      projectPath,
      limit: LOAD_MORE_LIMIT,
      skip,
      head: scope === 'branch',
    }).then(
      (page) => {
        if (requestSeq.current !== seq) return
        loadingMoreRef.current = false
        setState((prev) => (prev.key === key ? appendPage(prev, page) : prev))
      },
      (error: unknown) => {
        if (requestSeq.current !== seq) return
        loadingMoreRef.current = false
        setState((prev) =>
          prev.key === key
            ? { ...prev, loadingMore: false, loadMoreError: errorMessage(error) }
            : prev,
        )
      },
    )
  }, [
    active.hasMore,
    active.key,
    active.loading,
    active.nextSkip,
    enabled,
    key,
    projectPath,
    scope,
  ])

  return {
    commits,
    commitsByOid,
    layout,
    headOid: active.headOid,
    headAncestors,
    remotes: active.remotes,
    hasMore: active.hasMore,
    loaded: active.loaded,
    loading: active.loading,
    loadingMore: active.loadingMore,
    error: active.error,
    loadMoreError: active.loadMoreError,
    loadMore,
    refresh,
  }
}
