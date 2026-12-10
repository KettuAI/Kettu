import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { create } from 'zustand'
import { isBotRequestAwaitingApproval } from '@shared/bots'
import {
  DEFAULT_OVERVIEW_RECENT_LIMIT,
  selectRecentOverviewItems,
  type OverviewStatusFilter,
} from '@shared/overview-sessions'
import { createConcurrencyQueue, type QueueTask } from '@renderer/lib/async-queue'
import { routineHost } from '@renderer/lib/host'
import { readJson, writeJson } from '@renderer/lib/storage'
import { useBotsStore } from '@renderer/stores/bots'
import {
  findProjectForPath,
  isProjectArchived,
  isSessionInArchivedProject,
  useProjectsStore,
} from '@renderer/stores/projects'
import { useRoutinesStore } from '@renderer/stores/routines'
import { activeOverviewTree, childSummaries, useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { openOverview } from '@renderer/stores/view'
import { overviewBadgeCounts, type InboxFilterKind, type OverviewBadgeCounts } from './inbox-model'
import {
  isInboxRestSectionOpen,
  overviewRows,
  recentOverviewRows,
  type OverviewRow,
  type OverviewState,
} from './model'

export { isInboxRestSectionOpen }

function escalatedWorkSet(
  requestsById: ReturnType<typeof useBotsStore.getState>['requestsById'],
): ReadonlySet<string> {
  const set = new Set<string>()
  for (const req of Object.values(requestsById)) {
    if (isBotRequestAwaitingApproval(req) && req.sessionId) {
      set.add(req.sessionId)
    }
  }
  return set
}

export interface OverviewData {
  /** Pinned active rows (ready / you / running / waiting / stopped). */
  activeRows: OverviewRow[]
  /** Recent non-active sessions and finished tasks, sliced to the current limit. */
  recentRows: OverviewRow[]
  /** Total eligible recent items before slicing. */
  recentTotal: number
  /** Whether more recent items exist beyond the current slice. */
  recentHasMore: boolean
  /** Combined rows (`activeRows` followed by `recentRows`) for table views and preloading. */
  allRows: OverviewRow[]
}

/** Active Overview rows plus recent non-active sessions across all connected hosts. */
export function useOverviewData(recentLimit = DEFAULT_OVERVIEW_RECENT_LIMIT): OverviewData {
  const tasks = useTasksStore((s) => s.summaries)
  const byId = useSessionsStore((s) => s.byId)
  const bots = useBotsStore((s) => s.byId)
  const requestsById = useBotsStore((s) => s.requestsById)
  const routines = useRoutinesStore((s) => s.byId)
  const projects = useProjectsStore((s) => s.projects)

  const activeRows = useMemo(
    () =>
      overviewRows(tasks, activeOverviewTree(byId), escalatedWorkSet(requestsById), {
        bots,
        requestsById,
        routines,
        sessionsById: byId,
        routineHostOf: routineHost,
      }),
    [tasks, byId, bots, requestsById, routines],
  )

  return useMemo(() => {
    const excludeSessionIds = new Set<string>()
    const excludeTaskIds = new Set<string>()
    for (const row of activeRows) {
      if (row.kind === 'session') {
        excludeSessionIds.add(row.node.summary.id)
      } else if (row.kind === 'task') {
        excludeTaskIds.add(row.task.id)
      } else if (row.kind === 'routine') {
        if (row.node) excludeSessionIds.add(row.node.summary.id)
        if (row.run.sessionId) excludeSessionIds.add(row.run.sessionId)
      }
    }

    const recentSelection = selectRecentOverviewItems(byId, tasks, {
      excludeSessionIds,
      excludeTaskIds,
      bots,
      isArchivedProject: (summary) => isSessionInArchivedProject(summary, projects),
      isArchivedTaskProject: (projectPath) => {
        const owner = findProjectForPath(projects, projectPath)
        return owner !== undefined && isProjectArchived(owner)
      },
      limit: recentLimit,
    })

    const recentRows = recentOverviewRows(recentSelection.items, byId, (parentId) =>
      childSummaries(byId, parentId),
    )

    return {
      activeRows,
      recentRows,
      recentTotal: recentSelection.total,
      recentHasMore: recentSelection.hasMore,
      allRows: recentRows.length > 0 ? [...activeRows, ...recentRows] : activeRows,
    }
  }, [activeRows, byId, tasks, bots, projects, recentLimit])
}

/** The active rows, from the tasks, sessions, and running routines every connected host lists. */
export function useOverviewRows(): OverviewRow[] {
  return useOverviewData(0).activeRows
}

let cachedBadge: {
  tasks: object
  byId: object
  bots: object
  requestsById: object
  counts: OverviewBadgeCounts
} | null = null

function computeBadge(
  tasks: Parameters<typeof overviewRows>[0],
  byId: Parameters<typeof activeOverviewTree>[0],
  bots: ReturnType<typeof useBotsStore.getState>['byId'],
  requestsById: ReturnType<typeof useBotsStore.getState>['requestsById'],
): OverviewBadgeCounts {
  if (
    cachedBadge?.tasks !== tasks ||
    cachedBadge.byId !== byId ||
    cachedBadge.bots !== bots ||
    cachedBadge.requestsById !== requestsById
  ) {
    const counts = overviewBadgeCounts(
      tasks,
      byId,
      activeOverviewTree(byId),
      escalatedWorkSet(requestsById),
      { bots, requestsById },
    )
    if (
      cachedBadge &&
      cachedBadge.counts.waiting === counts.waiting &&
      cachedBadge.counts.ready === counts.ready
    ) {
      cachedBadge = { tasks, byId, bots, requestsById, counts: cachedBadge.counts }
    } else {
      cachedBadge = { tasks, byId, bots, requestsById, counts }
    }
  }
  return cachedBadge.counts
}

/**
 * Sidebar Overview badge counts: `waiting` counts individual pending requests across every host,
 * and `ready` counts ready-to-deliver items as the fallback when nothing waits.
 */
export function useOverviewBadge(): OverviewBadgeCounts {
  const tasks = useTasksStore((s) => s.summaries)
  const bots = useBotsStore((s) => s.byId)
  const requestsById = useBotsStore((s) => s.requestsById)
  return useSessionsStore((s) => computeBadge(tasks, s.byId, bots, requestsById))
}

/** Total waiting + ready items (kept for callers expecting a single count). */
export function useOverviewCount(): number {
  const { waiting, ready } = useOverviewBadge()
  return waiting > 0 ? waiting : ready
}

export type OverviewView = 'inbox' | 'flow' | 'timeline'
export type GroupBy = 'state' | 'project'

interface Prefs {
  view: OverviewView
  groupBy: GroupBy
}

const KEY = 'kettu:overview'
const DEFAULTS: Prefs = { view: 'inbox', groupBy: 'state' }
const listeners = new Set<() => void>()
let prefs: Prefs = { ...DEFAULTS, ...readJson<Partial<Prefs>>(KEY, {}) }

export function setOverviewPrefs(change: Partial<Prefs>): void {
  prefs = { ...prefs, ...change }
  writeJson(KEY, prefs)
  listeners.forEach((listener) => listener())
}

/** How the page was last looked at, kept across launches. */
export function useOverviewPrefs(): [Prefs, (change: Partial<Prefs>) => void] {
  const current = useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => prefs,
  )
  return [current, setOverviewPrefs]
}

// Cap concurrent task detail fetches so opening Overview with many tasks avoids IPC bursts.
const taskViewQueue = createConcurrencyQueue(4)

/** Reads the full view of each listed task once, for its documents and its workflow's names. */
export function useTaskViews(rows: readonly OverviewRow[]): void {
  const ids = rows.flatMap((row) => (row.kind === 'task' ? [row.task.id] : [])).join('\n')
  useEffect(() => {
    if (!ids) return
    const { views, read } = useTasksStore.getState()
    const queued: QueueTask<void>[] = []
    for (const id of ids.split('\n')) {
      if (views[id]) continue
      queued.push(
        taskViewQueue.enqueue(
          () =>
            read(id).then(
              () => undefined,
              () => undefined,
            ),
          { hasFallback: true, fallback: undefined },
        ),
      )
    }
    return () => {
      for (const task of queued) task.cancelIfQueued()
    }
  }, [ids])
}

export type StateFilter = OverviewState | 'all'

/** Ephemeral Overview UI state kept while switching tabs and cleared on sidebar re-click. */
interface OverviewUiStore {
  filter: StateFilter
  inboxStatusFilter: OverviewStatusFilter
  inboxKindFilter: InboxFilterKind
  inboxPicked: string | null
  inboxEnlargedKey: string | null
  inboxUnfolded: Record<string, boolean>
  recentLimit: number
  scrollTop: number
  setFilter(filter: StateFilter): void
  setInboxStatusFilter(filter: OverviewStatusFilter): void
  setInboxKindFilter(filter: InboxFilterKind): void
  setInboxPicked(picked: string | null): void
  setInboxEnlargedKey(key: string | null): void
  setInboxUnfolded(state: string, open: boolean): void
  toggleInboxUnfolded(state: string): void
  showMoreRecent(): void
  setScrollTop(scrollTop: number): void
  resetSessionView(): void
}

export const useOverviewUiStore = create<OverviewUiStore>()((set) => ({
  filter: 'all',
  inboxStatusFilter: 'all',
  inboxKindFilter: 'all',
  inboxPicked: null,
  inboxEnlargedKey: null,
  inboxUnfolded: {},
  recentLimit: DEFAULT_OVERVIEW_RECENT_LIMIT,
  scrollTop: 0,
  setFilter: (filter) => set({ filter }),
  setInboxStatusFilter: (inboxStatusFilter) =>
    set((s) => ({
      inboxStatusFilter,
      inboxKindFilter:
        inboxStatusFilter === 'running' || inboxStatusFilter === 'recent'
          ? 'all'
          : s.inboxKindFilter,
    })),
  setInboxKindFilter: (inboxKindFilter) => set({ inboxKindFilter }),
  setInboxPicked: (inboxPicked) => set({ inboxPicked }),
  setInboxEnlargedKey: (inboxEnlargedKey) => set({ inboxEnlargedKey }),
  setInboxUnfolded: (state, open) =>
    set((s) => ({
      inboxUnfolded: { ...s.inboxUnfolded, [state]: open },
    })),
  toggleInboxUnfolded: (state) =>
    set((s) => ({
      inboxUnfolded: { ...s.inboxUnfolded, [state]: !s.inboxUnfolded[state] },
    })),
  showMoreRecent: () =>
    set((s) => ({ recentLimit: s.recentLimit + DEFAULT_OVERVIEW_RECENT_LIMIT })),
  setScrollTop: (scrollTop) => set((s) => (s.scrollTop === scrollTop ? s : { scrollTop })),
  resetSessionView: () =>
    set({
      filter: 'all',
      inboxStatusFilter: 'all',
      inboxKindFilter: 'all',
      inboxEnlargedKey: null,
      recentLimit: DEFAULT_OVERVIEW_RECENT_LIMIT,
      scrollTop: 0,
    }),
}))

/** Opens Overview's Inbox with a specific request selected (and optionally enlarged for comparison). */
export function openOverviewDecision(sessionId: string, entryId: string, enlarge = false): void {
  const key = `${sessionId}:${entryId}`
  setOverviewPrefs({ view: 'inbox' })
  useOverviewUiStore.setState({
    inboxStatusFilter: 'all',
    inboxKindFilter: 'all',
    inboxPicked: key,
    inboxEnlargedKey: enlarge ? key : null,
    scrollTop: 0,
  })
  openOverview()
}
