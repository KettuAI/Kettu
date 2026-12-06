import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { create } from 'zustand'
import { createConcurrencyQueue, type QueueTask } from '@renderer/lib/async-queue'
import { readJson, writeJson } from '@renderer/lib/storage'
import { useBotsStore } from '@renderer/stores/bots'
import { activeOverviewTree, useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { countByState, overviewRows, type OverviewRow, type OverviewState } from './model'

function escalatedWorkSet(
  requestsById: ReturnType<typeof useBotsStore.getState>['requestsById'],
): ReadonlySet<string> {
  const set = new Set<string>()
  for (const req of Object.values(requestsById)) {
    if (req.status === 'waiting_user' && req.archivedAt === null && req.sessionId) {
      set.add(req.sessionId)
    }
  }
  return set
}

/** The page's rows, from the tasks and sessions every connected host lists. */
export function useOverviewRows(): OverviewRow[] {
  const tasks = useTasksStore((s) => s.summaries)
  const byId = useSessionsStore((s) => s.byId)
  const requestsById = useBotsStore((s) => s.requestsById)
  return useMemo(
    () => overviewRows(tasks, activeOverviewTree(byId), escalatedWorkSet(requestsById)),
    [tasks, byId, requestsById],
  )
}

let counted: { tasks: object; byId: object; requestsById: object; count: number } | null = null

function overviewCount(
  tasks: Parameters<typeof overviewRows>[0],
  byId: Parameters<typeof activeOverviewTree>[0],
  requestsById: ReturnType<typeof useBotsStore.getState>['requestsById'],
): number {
  if (counted?.tasks !== tasks || counted.byId !== byId || counted.requestsById !== requestsById) {
    const counts = countByState(
      overviewRows(tasks, activeOverviewTree(byId), escalatedWorkSet(requestsById)),
    )
    counted = { tasks, byId, requestsById, count: counts.ready + counts.you }
  }
  return counted.count
}

/**
 * What is for the user: ready to take, or waiting for an answer. The sidebar's frame shows it, so
 * it is worked out in the selector and the frame renders only when the number changes.
 */
export function useOverviewCount(): number {
  const tasks = useTasksStore((s) => s.summaries)
  const requestsById = useBotsStore((s) => s.requestsById)
  return useSessionsStore((s) => overviewCount(tasks, s.byId, requestsById))
}

export type OverviewView = 'inbox' | 'flow' | 'timeline'
export type GroupBy = 'state' | 'project'

interface Prefs {
  view: OverviewView
  groupBy: GroupBy
}

const KEY = 'kettu:overview'
const DEFAULTS: Prefs = { view: 'flow', groupBy: 'state' }
const listeners = new Set<() => void>()
let prefs: Prefs = { ...DEFAULTS, ...readJson<Partial<Prefs>>(KEY, {}) }

/** How the page was last looked at, kept across launches. */
export function useOverviewPrefs(): [Prefs, (change: Partial<Prefs>) => void] {
  const current = useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    () => prefs,
  )
  return [
    current,
    (change) => {
      prefs = { ...prefs, ...change }
      writeJson(KEY, prefs)
      listeners.forEach((listener) => listener())
    },
  ]
}

// 限制总览页批量预取任务详情的并发数，避免任务较多时一次性扇出过多 IPC。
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

/** 概览页运行期 UI 状态（筛选、Inbox 选中/折叠与滚动位置，切去其他会话再切回时保留，非持久化）。 */
interface OverviewUiStore {
  filter: StateFilter
  inboxPicked: string | null
  inboxUnfolded: Record<string, boolean>
  scrollTop: number
  setFilter(filter: StateFilter): void
  setInboxPicked(picked: string | null): void
  toggleInboxUnfolded(state: string): void
  setScrollTop(scrollTop: number): void
  resetSessionView(): void
}

export const useOverviewUiStore = create<OverviewUiStore>()((set) => ({
  filter: 'all',
  inboxPicked: null,
  inboxUnfolded: {},
  scrollTop: 0,
  setFilter: (filter) => set({ filter }),
  setInboxPicked: (inboxPicked) => set({ inboxPicked }),
  toggleInboxUnfolded: (state) =>
    set((s) => ({
      inboxUnfolded: { ...s.inboxUnfolded, [state]: !s.inboxUnfolded[state] },
    })),
  setScrollTop: (scrollTop) => set((s) => (s.scrollTop === scrollTop ? s : { scrollTop })),
  resetSessionView: () => set({ filter: 'all', scrollTop: 0 }),
}))
