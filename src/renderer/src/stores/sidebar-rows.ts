// Pure sidebar row composition helpers shared by the sessions store: joins sessions and tasks,
// letting active/completed workflows adopt their origin session while stopped workflows fold
// underneath the original conversation.

import type { TaskSummary } from '@shared/workflow'
import type { SessionNode } from './sessions'

/**
 * A row of a sidebar group: a session with its sub-sessions (and any stopped workflows that
 * started from it), a task with its steps and adopted origin conversation, or one Bot's work
 * sessions folded into a single row.
 */
export type SidebarRow =
  | { kind: 'session'; id: string; node: SessionNode; stoppedTasks?: TaskSummary[] }
  | { kind: 'task'; id: string; task: TaskSummary; origin?: SessionNode }
  | { kind: 'bot-work'; id: string; botId: string; nodes: SessionNode[] }

/** A row that stands for one session or one task. */
export type ListedRow = Extract<SidebarRow, { kind: 'session' | 'task' }>

/** Builds combined session and task rows for a single sidebar group. */
export function buildSidebarRows(
  nodes: readonly SessionNode[],
  tasks: readonly TaskSummary[],
): ListedRow[] {
  const byId = new Map(nodes.map((node) => [node.summary.id, node]))
  const origins = new Map<string, SessionNode>()
  const taken = new Set<string>()
  const stoppedByOrigin = new Map<string, TaskSummary[]>()
  const nestedStopped = new Set<string>()
  const orderedTasks = [...tasks].sort((a, b) => b.createdAt - a.createdAt)
  for (const task of orderedTasks) {
    if (task.status === 'cancelled') continue
    const id = task.from?.sessionId
    const node = id ? byId.get(id) : undefined
    if (!node || taken.has(node.summary.id)) continue
    origins.set(task.id, node)
    taken.add(node.summary.id)
  }
  for (const task of orderedTasks) {
    if (task.status !== 'cancelled') continue
    const id = task.from?.sessionId
    const node = id ? byId.get(id) : undefined
    if (!node || taken.has(node.summary.id)) continue
    let list = stoppedByOrigin.get(node.summary.id)
    if (!list) stoppedByOrigin.set(node.summary.id, (list = []))
    list.push(task)
    nestedStopped.add(task.id)
  }
  return [
    ...nodes
      .filter((node) => !taken.has(node.summary.id))
      .map((node): ListedRow => {
        const stoppedTasks = stoppedByOrigin.get(node.summary.id)
        return stoppedTasks
          ? { kind: 'session', id: node.summary.id, node, stoppedTasks }
          : { kind: 'session', id: node.summary.id, node }
      }),
    ...tasks
      .filter((task) => !nestedStopped.has(task.id))
      .map((task): ListedRow => {
        const origin = origins.get(task.id)
        return origin
          ? { kind: 'task', id: task.id, task, origin }
          : { kind: 'task', id: task.id, task }
      }),
  ]
}

/** Latest non-cancelled task in `groupTasks` that adopts `rootSessionId` as its origin. */
export function latestAdoptingTask(
  groupTasks: readonly TaskSummary[],
  rootSessionId: string,
): TaskSummary | undefined {
  let latest: TaskSummary | undefined
  for (const task of groupTasks) {
    if (task.status === 'cancelled') continue
    if (task.from?.sessionId !== rootSessionId) continue
    if (!latest || task.createdAt > latest.createdAt) latest = task
  }
  return latest
}
