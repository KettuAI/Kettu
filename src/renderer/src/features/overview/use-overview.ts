import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { readJson, writeJson } from '@renderer/lib/storage'
import { liveTree, useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { countByState, overviewRows, type OverviewRow, type OverviewState } from './model'

/** The page's rows, from the tasks and sessions every connected host lists. */
export function useOverviewRows(): OverviewRow[] {
  const tasks = useTasksStore((s) => s.summaries)
  const byId = useSessionsStore((s) => s.byId)
  return useMemo(() => overviewRows(tasks, liveTree(byId)), [tasks, byId])
}

let counted: { tasks: object; byId: object; count: number } | null = null

function overviewCount(
  tasks: Parameters<typeof overviewRows>[0],
  byId: Parameters<typeof liveTree>[0],
): number {
  if (counted?.tasks !== tasks || counted.byId !== byId) {
    const counts = countByState(overviewRows(tasks, liveTree(byId)))
    counted = { tasks, byId, count: counts.ready + counts.you }
  }
  return counted.count
}

/**
 * What is for the user: ready to take, or waiting for an answer. The sidebar's frame shows it, so
 * it is worked out in the selector and the frame renders only when the number changes.
 */
export function useOverviewCount(): number {
  const tasks = useTasksStore((s) => s.summaries)
  return useSessionsStore((s) => overviewCount(tasks, s.byId))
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

/** Reads the full view of each listed task once, for its documents and its workflow's names. */
export function useTaskViews(rows: readonly OverviewRow[]): void {
  const ids = rows.flatMap((row) => (row.kind === 'task' ? [row.task.id] : [])).join('\n')
  useEffect(() => {
    if (!ids) return
    const { views, read } = useTasksStore.getState()
    for (const id of ids.split('\n')) if (!views[id]) void read(id).catch(() => undefined)
  }, [ids])
}

export type StateFilter = OverviewState | 'all'
