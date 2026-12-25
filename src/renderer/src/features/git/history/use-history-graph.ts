import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  GIT_GRAPH_DEFAULT_LIMIT,
  changedFileCount,
  hasBranchGraphFilter,
  type BranchGraphCommit,
  type BranchGraphFilter,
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
import { branchGraphFilterKey } from './history-filter-model'

const LOAD_MORE_LIMIT = 160
const PICKAXE_SLOW_DELAY_MS = 120
const FILTER_SLOW_DELAY_MS = 260

let graphRequestCounter = 0

function nextGraphRequestId(): string {
  graphRequestCounter += 1
  return `git-graph-${Date.now().toString(36)}-${graphRequestCounter.toString(36)}`
}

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
  stopped: boolean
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
  loading = true,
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
    loading,
    loadingMore: false,
    stopped: false,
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
  isFiltered: boolean,
): HistoryGraphState {
  const seen = new Set<string>()
  const commits: BranchGraphCommit[] = []
  for (const commit of page.commits) {
    if (seen.has(commit.oid)) continue
    seen.add(commit.oid)
    commits.push(commit)
  }
  const wipParentOid = !isFiltered && hasChanges && commits.length > 0 ? page.headOid : null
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
    stopped: false,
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
      stopped: false,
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
    stopped: false,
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
  /** Optional canonical ref (`refs/heads/*`, `refs/remotes/*`, `refs/tags/*`) for single-source views. */
  ref?: string | null
  /** Request per-commit line insertions and deletions (only when the Changed lines column is shown). */
  stats?: boolean
  /** Optional Git-side commit filter (`--grep`, `--author`, `-S`, pathspec, dates). */
  filter?: BranchGraphFilter | null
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
  /** True when a filtered query is active on this graph instance. */
  filtered: boolean
  /** True when the active filter includes a `-S` pickaxe search. */
  hasPickaxe: boolean
  /** True while a filtered read has been running long enough to show searching + Stop UI. */
  slowLoading: boolean
  /** True when the user explicitly stopped a slow filtered search. */
  stopped: boolean
  error: string | null
  loadMoreError: string | null
  loadMore: () => void
  refresh: () => void
  /** Stops any in-flight filtered read and kills its Git process on the host. */
  stop: () => void
}

/**
 * Loads paginated commit history for `'branch'` (`head: true`) or `'all'` (`head: false`) scope,
 * optionally filtered by Git on the host. Cancels superseded or unmounted filtered reads via
 * `git.cancelGraph`, updates remote-presence dots in place after pushes, and tracks slow `-S`
 * searches so the user can stop them at any time.
 */
export function useHistoryGraph({
  projectPath,
  scope,
  status,
  enabled = true,
  maxColumns = HISTORY_GRAPH_MAX_SIDE_LANES,
  ref = null,
  stats = false,
  filter = null,
}: UseHistoryGraphOptions): HistoryGraphData {
  // Keep `maxColumns` out of the fetch key so maximizing/restoring recomputes lanes in place
  // without re-fetching commits or dropping loaded pages and scroll state.
  const effectiveScope: HistoryScope = ref !== null ? 'all' : scope
  const normalizedMaxColumns =
    effectiveScope === 'branch'
      ? 1
      : maxColumns === undefined || !Number.isFinite(maxColumns)
        ? null
        : Math.max(1, Math.trunc(maxColumns))

  const isFiltered = hasBranchGraphFilter(filter)
  const hasPickaxe = Boolean(isFiltered && filter?.text)
  const filterKey = branchGraphFilterKey(isFiltered ? filter : null)
  const key = `${projectPath}\0${effectiveScope}\0${ref ?? ''}\0${filterKey}`

  const hasChanges = status ? changedFileCount(status.changes) > 0 : false
  const hasChangesRef = useRef(hasChanges)
  const maxColumnsRef = useRef(maxColumns)
  const filterRef = useRef(filter)
  useLayoutEffect(() => {
    hasChangesRef.current = hasChanges
    maxColumnsRef.current = maxColumns
    filterRef.current = filter
  }, [filter, hasChanges, maxColumns])

  const [state, setState] = useState<HistoryGraphState>(() =>
    emptyState(key, effectiveScope, maxColumns, enabled && Boolean(projectPath)),
  )
  const [reloadTick, setReloadTick] = useState(0)
  const [slowLoading, setSlowLoading] = useState(false)
  const graphRevision = useGitStore((s) => s.graphRevision[projectPath] ?? 0)
  const requestSeq = useRef(0)
  const loadingMoreRef = useRef(false)
  const activeRequestRef = useRef<{ projectPath: string; requestId: string } | null>(null)

  const cancelInFlight = useCallback(() => {
    const activeReq = activeRequestRef.current
    if (!activeReq) return
    activeRequestRef.current = null
    void host('git.cancelGraph', activeReq).catch(() => {})
  }, [])

  // Changes that require reloading page 0 silently (HEAD/branch moved, or fetch in `all` scope).
  // Pushing keeps HEAD, branch, lastFetchedAt, and behind unchanged, so it never triggers a reload.
  const headOidSig = status?.head.oid ?? null
  const branchSig = status?.head.branch ?? null
  const fetchedInAllSig =
    effectiveScope === 'all' && !isFiltered
      ? `${status?.lastFetchedAt ?? 0}:${status?.upstream?.behind ?? 0}`
      : ''

  useEffect(() => {
    if (!enabled || !projectPath) {
      cancelInFlight()
      return
    }
    cancelInFlight()
    const seq = ++requestSeq.current
    loadingMoreRef.current = false
    const activeFilter = isFiltered ? (filterRef.current ?? undefined) : undefined
    const requestId = isFiltered ? nextGraphRequestId() : undefined
    if (requestId) activeRequestRef.current = { projectPath, requestId }

    let live = true
    const slowTimer = isFiltered
      ? setTimeout(
          () => {
            if (live && requestSeq.current === seq) setSlowLoading(true)
          },
          hasPickaxe ? PICKAXE_SLOW_DELAY_MS : FILTER_SLOW_DELAY_MS,
        )
      : null

    host('git.graph', {
      projectPath,
      limit: GIT_GRAPH_DEFAULT_LIMIT,
      skip: 0,
      ...(ref !== null ? { ref } : { head: effectiveScope === 'branch' }),
      ...(stats ? { stats: true } : {}),
      ...(activeFilter ? { filter: activeFilter } : {}),
      ...(requestId ? { requestId } : {}),
    }).then(
      (page) => {
        if (slowTimer !== null) clearTimeout(slowTimer)
        if (requestId && activeRequestRef.current?.requestId === requestId) {
          activeRequestRef.current = null
        }
        if (!live || requestSeq.current !== seq) return
        setSlowLoading(false)
        if (page.cancelled) return
        setState(
          buildStateFromPage(
            key,
            page,
            effectiveScope,
            maxColumnsRef.current,
            hasChangesRef.current,
            isFiltered,
          ),
        )
      },
      (error: unknown) => {
        if (slowTimer !== null) clearTimeout(slowTimer)
        if (requestId && activeRequestRef.current?.requestId === requestId) {
          activeRequestRef.current = null
        }
        if (!live || requestSeq.current !== seq) return
        setSlowLoading(false)
        const message = errorMessage(error)
        setState((prev) =>
          prev.key === key
            ? {
                ...prev,
                loaded: true,
                loading: false,
                loadingMore: false,
                stopped: false,
                error: message,
              }
            : {
                ...emptyState(key, effectiveScope, maxColumnsRef.current, false),
                loaded: true,
                loading: false,
                error: message,
              },
        )
      },
    )

    return () => {
      live = false
      if (slowTimer !== null) clearTimeout(slowTimer)
      setSlowLoading(false)
      if (requestId && activeRequestRef.current?.requestId === requestId) {
        activeRequestRef.current = null
        void host('git.cancelGraph', { projectPath, requestId }).catch(() => {})
      }
    }
  }, [
    branchSig,
    cancelInFlight,
    effectiveScope,
    enabled,
    fetchedInAllSig,
    filterKey,
    graphRevision,
    hasPickaxe,
    headOidSig,
    isFiltered,
    key,
    projectPath,
    ref,
    reloadTick,
    stats,
  ])

  const active = useMemo(() => {
    if (state.key === key) return state
    // During fast non-pickaxe filter typing on the same repo, retain prior commits briefly
    // so live typing does not flash empty skeletons before a ~40 ms git log returns.
    if (
      isFiltered &&
      !hasPickaxe &&
      !slowLoading &&
      state.loaded &&
      state.commits.length > 0 &&
      state.key.startsWith(`${projectPath}\0${effectiveScope}\0${ref ?? ''}\0`)
    ) {
      return { ...state, loading: true, loadingMore: false, stopped: false, error: null }
    }
    return emptyState(key, effectiveScope, maxColumns, enabled && Boolean(projectPath))
  }, [
    effectiveScope,
    enabled,
    hasPickaxe,
    isFiltered,
    key,
    maxColumns,
    projectPath,
    ref,
    slowLoading,
    state,
  ])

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
    () =>
      !isFiltered && effectiveScope === 'all'
        ? computeHeadAncestors(commits, active.headOid)
        : null,
    [active.headOid, commits, effectiveScope, isFiltered],
  )

  // Keep the wip row and lane cap in sync without re-fetching commits (e.g. maximize <-> restore).
  const layout = useMemo(() => {
    if (!active.loaded || active.commits.length === 0) return active.layout
    const includeWip =
      !isFiltered &&
      hasChanges &&
      (ref === null ||
        (status?.head.branch !== null && ref === `refs/heads/${status?.head.branch}`))
    const desiredWipParent = includeWip ? active.headOid : null
    if (
      active.layout.wipParentOid === desiredWipParent &&
      active.layout.headOid === active.headOid &&
      active.layout.maxColumns === normalizedMaxColumns
    ) {
      return active.layout
    }
    return computeHistoryGraphLayout(
      active.commits,
      layoutOptionsFor(effectiveScope, maxColumns, desiredWipParent, active.headOid),
    )
  }, [
    active.commits,
    active.headOid,
    active.layout,
    active.loaded,
    effectiveScope,
    hasChanges,
    isFiltered,
    maxColumns,
    normalizedMaxColumns,
    ref,
    status?.head.branch,
  ])

  const refresh = useCallback(() => {
    cancelInFlight()
    loadingMoreRef.current = false
    setSlowLoading(false)
    setState((prev) =>
      prev.key === key
        ? { ...prev, loading: true, stopped: false, error: null, loadMoreError: null }
        : emptyState(key, effectiveScope, maxColumns, true),
    )
    setReloadTick((n) => n + 1)
  }, [cancelInFlight, effectiveScope, key, maxColumns])

  const stop = useCallback(() => {
    requestSeq.current += 1
    loadingMoreRef.current = false
    cancelInFlight()
    setSlowLoading(false)
    setState((prev) =>
      prev.key === key
        ? { ...prev, loading: false, loadingMore: false, stopped: true }
        : {
            ...emptyState(key, effectiveScope, maxColumns, false),
            loaded: true,
            loading: false,
            stopped: true,
          },
    )
  }, [cancelInFlight, effectiveScope, key, maxColumns])

  const loadMore = useCallback(() => {
    if (
      !enabled ||
      !projectPath ||
      loadingMoreRef.current ||
      active.loading ||
      active.stopped ||
      !active.hasMore ||
      active.key !== key
    ) {
      return
    }
    const seq = requestSeq.current
    const skip = active.nextSkip
    const activeFilter = isFiltered ? (filterRef.current ?? undefined) : undefined
    const requestId = isFiltered ? nextGraphRequestId() : undefined
    if (requestId) activeRequestRef.current = { projectPath, requestId }

    loadingMoreRef.current = true
    setState((prev) =>
      prev.key === key ? { ...prev, loadingMore: true, loadMoreError: null } : prev,
    )

    host('git.graph', {
      projectPath,
      limit: LOAD_MORE_LIMIT,
      skip,
      ...(ref !== null ? { ref } : { head: effectiveScope === 'branch' }),
      ...(stats ? { stats: true } : {}),
      ...(activeFilter ? { filter: activeFilter } : {}),
      ...(requestId ? { requestId } : {}),
    }).then(
      (page) => {
        if (requestId && activeRequestRef.current?.requestId === requestId) {
          activeRequestRef.current = null
        }
        if (requestSeq.current !== seq) return
        loadingMoreRef.current = false
        if (page.cancelled) {
          setState((prev) => (prev.key === key ? { ...prev, loadingMore: false } : prev))
          return
        }
        setState((prev) => (prev.key === key ? appendPage(prev, page) : prev))
      },
      (error: unknown) => {
        if (requestId && activeRequestRef.current?.requestId === requestId) {
          activeRequestRef.current = null
        }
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
    active.stopped,
    effectiveScope,
    enabled,
    isFiltered,
    key,
    projectPath,
    ref,
    stats,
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
    filtered: isFiltered,
    hasPickaxe,
    slowLoading: isFiltered && (active.loading || active.loadingMore) && slowLoading,
    stopped: isFiltered && active.stopped,
    error: active.error,
    loadMoreError: active.loadMoreError,
    loadMore,
    refresh,
    stop,
  }
}
