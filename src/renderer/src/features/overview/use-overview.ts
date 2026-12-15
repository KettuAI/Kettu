// Unified Home page hooks and UI store: active rows for blocking task needs, blocking-only
// sidebar badge counts, Running Now projection, and ephemeral Home workbench UI state.

import { useEffect, useMemo } from 'react'
import { create } from 'zustand'
import type { SessionSummary } from '@shared/agent-host'
import type { AgentId } from '@shared/thread'
import { isBotRequestAwaitingApproval } from '@shared/bots'
import { countBlockingHomeBadge, type HomeTab, type HomeTagTone } from '@shared/home-inbox'
import { createConcurrencyQueue, type QueueTask } from '@renderer/lib/async-queue'
import { routineHost } from '@renderer/lib/host'
import { useBotsStore } from '@renderer/stores/bots'
import { useRoutinesStore } from '@renderer/stores/routines'
import {
  activeOverviewTree,
  childSummaries,
  runningNowSessionSummaries,
  useSessionsStore,
  waitingSessionSummaries,
} from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { openOverview } from '@renderer/stores/view'
import type { OverviewBadgeCounts } from './inbox-model'
import { overviewRows, type OverviewRow } from './model'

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

/** Active workflow task rows only; avoids subscribing Home to every session/bot/routine tick. */
export function useOverviewTaskRows(): OverviewRow[] {
  const tasks = useTasksStore((s) => s.summaries)
  return useMemo(() => overviewRows(tasks, []), [tasks])
}

/** Active rows (tasks, sessions, running routines) across all connected hosts. */
export function useOverviewRows(): OverviewRow[] {
  const tasks = useTasksStore((s) => s.summaries)
  const byId = useSessionsStore((s) => s.byId)
  const bots = useBotsStore((s) => s.byId)
  const requestsById = useBotsStore((s) => s.requestsById)
  const routines = useRoutinesStore((s) => s.byId)

  return useMemo(
    () =>
      overviewRows(tasks, activeOverviewTree(byId), escalatedWorkSet(requestsById), {
        bots,
        requestsById,
        routines,
        sessionsById: byId,
        routineSessions: runningNowSessionSummaries(byId),
        getChildren: (parentId) => childSummaries(byId, parentId),
        routineHostOf: routineHost,
      }),
    [tasks, byId, bots, requestsById, routines],
  )
}

let cachedBadge: {
  tasks: object
  byId: object
  waitingSessions: readonly SessionSummary[]
  bots: object
  tasksDependOnSessions: boolean
  counts: OverviewBadgeCounts
} | null = null

function tasksDependOnSessionMap(
  tasks: ReturnType<typeof useTasksStore.getState>['summaries'],
): boolean {
  for (const key in tasks) {
    const task = tasks[key]
    if (
      task &&
      task.archivedAt === null &&
      task.status === 'running' &&
      !task.error &&
      task.needsYou &&
      (!task.needKinds || task.needKinds.length === 0)
    ) {
      return true
    }
  }
  return false
}

function computeBadge(
  tasks: ReturnType<typeof useTasksStore.getState>['summaries'],
  byId: ReturnType<typeof useSessionsStore.getState>['byId'],
  bots: ReturnType<typeof useBotsStore.getState>['byId'],
): OverviewBadgeCounts {
  const waitingSessions = waitingSessionSummaries(byId)
  if (
    cachedBadge &&
    cachedBadge.tasks === tasks &&
    cachedBadge.bots === bots &&
    cachedBadge.waitingSessions === waitingSessions &&
    (!cachedBadge.tasksDependOnSessions || cachedBadge.byId === byId)
  ) {
    return cachedBadge.counts
  }
  const waiting = countBlockingHomeBadge(tasks, byId, bots, waitingSessions)
  const tasksDependOnSessions =
    cachedBadge && cachedBadge.tasks === tasks
      ? cachedBadge.tasksDependOnSessions
      : tasksDependOnSessionMap(tasks)
  const counts =
    cachedBadge && cachedBadge.counts.waiting === waiting ? cachedBadge.counts : { waiting }
  cachedBadge = { tasks, byId, waitingSessions, bots, tasksDependOnSessions, counts }
  return counts
}

/**
 * Sidebar Home badge counts: `waiting` counts ONLY blocking items (`Needs you`) across every
 * connected host. Non-blocking `agentInbox` messages never increment this badge.
 */
export function useOverviewBadge(): OverviewBadgeCounts {
  const tasks = useTasksStore((s) => s.summaries)
  const bots = useBotsStore((s) => s.byId)
  return useSessionsStore((s) => computeBadge(tasks, s.byId, bots))
}

/** Blocking count for callers expecting a single number. */
export function useOverviewCount(): number {
  return useOverviewBadge().waiting
}

// Cap concurrent task detail fetches so opening Home with many tasks avoids IPC bursts.
const taskViewQueue = createConcurrencyQueue(4)

/** Reads the full view of each active workflow task once, for its steps and documents. */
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

/** Locally captured record of a blocking request answered during this app session (Done tab). */
export interface DoneBlockingItem {
  key: string
  sessionId: string | null
  taskId: string | null
  projectPath: string
  hostId: string | null
  agentId: AgentId | null
  agentHostId: string | null
  botId: string | null
  title: string
  taskTitle: string
  context?: string
  tagLabel: string
  tagTone: HomeTagTone
  askedAt: number
  answeredAt: number
  answerLabel: string
  declined: boolean
  facts?: { label: string; value: string; mono?: boolean }[]
}

/** Ephemeral Home workbench UI state kept across route switches and reset on sidebar re-click. */
interface HomeUiStore {
  tab: HomeTab
  pickedOpen: string | null
  pickedDone: string | null
  enlargedKey: string | null
  deferredBlocking: Record<string, number>
  recentDoneBlocking: DoneBlockingItem[]
  /** `null` = follow auto responsive threshold (< 1400px folds); boolean = manual user choice. */
  taskPanelManual: boolean | null
  setTab(tab: HomeTab): void
  setPicked(tab: HomeTab, key: string | null): void
  setEnlargedKey(key: string | null): void
  deferBlocking(key: string): void
  recordDoneBlocking(item: DoneBlockingItem): void
  setTaskPanelManual(open: boolean | null): void
  resetSessionView(): void
}

const MAX_RECENT_DONE_BLOCKING = 50

export const useOverviewUiStore = create<HomeUiStore>()((set) => ({
  tab: 'open',
  pickedOpen: null,
  pickedDone: null,
  enlargedKey: null,
  deferredBlocking: {},
  recentDoneBlocking: [],
  taskPanelManual: null,
  setTab: (tab) => set({ tab, enlargedKey: null }),
  setPicked: (tab, key) => set(tab === 'open' ? { pickedOpen: key } : { pickedDone: key }),
  setEnlargedKey: (enlargedKey) => set({ enlargedKey }),
  deferBlocking: (key) =>
    set((s) => ({
      deferredBlocking: { ...s.deferredBlocking, [key]: Date.now() },
    })),
  recordDoneBlocking: (item) =>
    set((s) => ({
      recentDoneBlocking: [
        item,
        ...s.recentDoneBlocking.filter((existing) => existing.key !== item.key),
      ].slice(0, MAX_RECENT_DONE_BLOCKING),
    })),
  setTaskPanelManual: (taskPanelManual) => set({ taskPanelManual }),
  resetSessionView: () =>
    set({
      tab: 'open',
      enlargedKey: null,
    }),
}))

/** Opens Home with a specific blocking request selected (and optionally enlarged for comparison). */
export function openOverviewDecision(sessionId: string, entryId: string, enlarge = false): void {
  const key = `${sessionId}:${entryId}`
  useOverviewUiStore.setState({
    tab: 'open',
    pickedOpen: key,
    enlargedKey: enlarge ? key : null,
  })
  openOverview()
}
