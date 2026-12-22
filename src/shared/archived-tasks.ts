import type { TaskSummary } from './workflow'

/**
 * The archived workflow tasks of one host, null being this computer, the latest archived first.
 * `hosts` names the host each task runs on; a task it does not name yet belongs to no list.
 */
export function archivedTasks(
  summaries: Readonly<Record<string, TaskSummary>>,
  hosts: Readonly<Record<string, string | null>>,
  hostId: string | null,
): TaskSummary[] {
  return Object.values(summaries)
    .filter((task) => !!task.archivedAt && hosts[task.id] === hostId)
    .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0))
}
