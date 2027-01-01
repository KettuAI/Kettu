// The sidebar's status arrangement: every listed row across the projects, sorted into one section
// each by what it needs. The list, the Settled shelf, the keyboard and Locate read this one model.

import { collectWorkflowStepSessions } from '@shared/activity-workflow'
import { showsFailure, type Project, type SessionSummary } from '@shared/agent-host'
import { getProjectOwnershipIndex } from '@shared/project-ownership'
import { isSettled } from '@shared/session-organization'
import { isGloballyPinned } from '@shared/session-pin'
import { matchesSidebarStatusFilters, type SidebarStatusFilter } from '@shared/sidebar-view'
import type { TaskSummary } from '@shared/workflow'
import { allTaskStepSessionIds } from '@shared/workflow-step-rows'
import { projectNameHints } from '@renderer/features/session/project-names'
import { hostOfPath } from '@renderer/lib/host-paths'
import { isProjectArchived } from '@renderer/stores/projects'
import { sameNode } from '@renderer/stores/session-nodes'
import {
  projectSessionTree,
  sessionTree,
  type ListedRow,
  type SessionNode,
} from '@renderer/stores/sessions'
import { buildSidebarRows } from '@renderer/stores/sidebar-rows'
import { classifyActivityNode, classifyActivityTask } from '../activity-sessions'

const STATUS_SECTIONS = ['needs', 'running', 'active', 'settled'] as const
export type StatusSection = (typeof STATUS_SECTIONS)[number]

export interface StatusItem {
  /** The row's own id: its session's or its task's. */
  id: string
  row: ListedRow
  section: StatusSection
  hostId: string | null
  /** Its project, null for No project. */
  project: Project | null
  /** Its project's name, with the folder that tells two of one name apart. */
  projectLabel: string | null
  /** What orders it in its section, larger first; Settled is by when it was settled. */
  sortAt: number
  /** A project pin keeps it at the top of Active. */
  projectPinnedAt: number | null
}

export type StatusSections = Readonly<Record<StatusSection, readonly StatusItem[]>>

export interface StatusModelInput {
  byId: Record<string, SessionSummary>
  tasks: Record<string, TaskSummary>
  projects: readonly Project[]
  /** The computers the sidebar shows; null for this computer alone. */
  hosts: readonly (string | null)[] | null
  away: readonly string[]
  shownBotIds?: ReadonlySet<string>
  filters: readonly SidebarStatusFilter[]
}

export const EMPTY_STATUS_SECTIONS: StatusSections = {
  needs: [],
  running: [],
  active: [],
  settled: [],
}

function nodeSection(node: SessionNode, away: boolean): StatusSection {
  const summary = node.summary
  const settled = isSettled(summary)
  if (away) return settled ? 'settled' : 'active'
  const bucket = classifyActivityNode(node)?.bucket
  if (bucket === 'waiting' || bucket === 'interrupted') return 'needs'
  if (bucket === 'running' || bucket === 'background') return 'running'
  // A failure shows, wherever it was put away.
  if (settled && !showsFailure(summary)) return 'settled'
  return 'active'
}

function taskSection(
  task: TaskSummary,
  byId: Record<string, SessionSummary>,
  away: boolean,
): StatusSection {
  // What an offline computer's task last said is not known to hold.
  if (away) return 'active'
  const bucket = classifyActivityTask(task, collectWorkflowStepSessions(task, byId))?.bucket
  if (bucket === 'waiting' || bucket === 'interrupted') return 'needs'
  if (bucket === 'running' || bucket === 'background') return 'running'
  return 'active'
}

function rowSortAt(row: ListedRow, section: StatusSection): number {
  if (row.kind === 'session') {
    const summary = row.node.summary
    if (section === 'settled') return summary.settledAt ?? 0
    // A run keeps its place while it streams: the newest started first.
    if (section === 'running') return summary.turnStartedAt ?? summary.createdAt
    const stopped = row.stoppedTasks?.reduce((at, task) => Math.max(at, task.updatedAt), 0) ?? 0
    return Math.max(row.node.latestAt, stopped)
  }
  if (section === 'running') return row.task.createdAt
  return Math.max(row.task.updatedAt, row.origin?.latestAt ?? 0)
}

function compareItems(a: StatusItem, b: StatusItem): number {
  if (a.section === 'active') {
    const pinned = (b.projectPinnedAt !== null ? 1 : 0) - (a.projectPinnedAt !== null ? 1 : 0)
    if (pinned !== 0) return pinned
    if (a.projectPinnedAt !== null && b.projectPinnedAt !== null) {
      return a.projectPinnedAt - b.projectPinnedAt || (a.id < b.id ? -1 : 1)
    }
  }
  return b.sortAt - a.sortAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

function projectPinOf(row: ListedRow): number | null {
  const pinned = row.kind === 'session' ? row.node.summary : row.task
  return pinned.pinScope === 'project' ? (pinned.pinnedAt ?? null) : null
}

/**
 * The tasks each project lists, as `listedProjectTasks` finds them, in one pass over the tasks
 * instead of one per project.
 */
function projectTasksOf(
  tasks: Record<string, TaskSummary>,
  visible: readonly Project[],
  projects: readonly Project[],
): Map<Project, TaskSummary[]> {
  const out = new Map<Project, TaskSummary[]>()
  const shown = new Set(visible)
  const owners = getProjectOwnershipIndex(projects)
  const listed = Object.values(tasks)
    .filter((task) => !isGloballyPinned(task) && !task.archivedAt)
    .sort((a, b) => b.updatedAt - a.updatedAt)
  for (const task of listed) {
    // A path has one owner among the projects, found by key rather than by asking each project.
    const owner = owners.ownerForPath(task.projectPath)
    if (!owner || !shown.has(owner)) continue
    const list = out.get(owner)
    if (list) list.push(task)
    else out.set(owner, [task])
  }
  return out
}

/** Sorts every row the sidebar lists by project into the status sections. */
export function buildStatusSections(input: StatusModelInput): StatusSections {
  const { byId, tasks, projects, hosts, away, shownBotIds, filters } = input
  const scope: readonly (string | null)[] = hosts ?? [null]
  const awaySet = new Set(away)
  const visible = projects.filter(
    (project) => !isProjectArchived(project) && scope.includes(hostOfPath(project.path)),
  )
  const hints = projectNameHints(visible)
  const out: Record<StatusSection, StatusItem[]> = {
    needs: [],
    running: [],
    active: [],
    settled: [],
  }
  const seen = new Set<string>()
  const add = (rows: readonly ListedRow[], project: Project | null, hostId: string | null) => {
    const hostAway = hostId !== null && awaySet.has(hostId)
    const hint = project ? hints.get(project.path) : undefined
    const projectLabel = project ? (hint ? `${project.name} · ${hint}` : project.name) : null
    for (const row of rows) {
      if (seen.has(row.id)) continue
      seen.add(row.id)
      if (filters.length > 0 && !matchesSidebarStatusFilters(row, filters, { away: hostAway })) {
        continue
      }
      const section =
        row.kind === 'session'
          ? nodeSection(row.node, hostAway)
          : taskSection(row.task, byId, hostAway)
      out[section].push({
        id: row.id,
        row,
        section,
        hostId,
        project,
        projectLabel,
        sortAt: rowSortAt(row, section),
        projectPinnedAt: projectPinOf(row),
      })
    }
  }
  const projectTasks = projectTasksOf(tasks, visible, projects)
  for (const project of visible) {
    const tree = projectSessionTree(byId, project, projects, shownBotIds)
    add(buildSidebarRows(tree, projectTasks.get(project) ?? []), project, hostOfPath(project.path))
  }
  for (const hostId of scope) {
    add(buildSidebarRows(sessionTree(byId, null, hostId), []), null, hostId)
  }
  if (out.needs.length + out.running.length + out.active.length + out.settled.length === 0) {
    return EMPTY_STATUS_SECTIONS
  }
  for (const section of STATUS_SECTIONS) out[section].sort(compareItems)
  return out
}

/** Whether `sessionId` shows in `item`'s row or under it: a sub-session, a sub-agent or a step. */
export function itemHolds(item: StatusItem, sessionId: string): boolean {
  if (item.id === sessionId) return true
  const holds = (node: SessionNode): boolean =>
    node.summary.id === sessionId ||
    node.subagents.some((agent) => agent.id === sessionId) ||
    node.children.some(holds)
  if (item.row.kind === 'session') return holds(item.row.node)
  if (item.row.origin && holds(item.row.origin)) return true
  return allTaskStepSessionIds(item.row.task).includes(sessionId)
}

/** Keeps the items of `prev` that did not change, so their rows skip rendering. */
export function keepSameSections(prev: StatusSections, next: StatusSections): StatusSections {
  if (prev === next) return prev
  const byId = new Map<string, StatusItem>()
  for (const section of STATUS_SECTIONS) for (const item of prev[section]) byId.set(item.id, item)
  let changed = false
  const out = {} as Record<StatusSection, readonly StatusItem[]>
  for (const section of STATUS_SECTIONS) {
    const list = next[section].map((item) => {
      const old = byId.get(item.id)
      return old && sameItem(old, item) ? old : item
    })
    const before = prev[section]
    const same = before.length === list.length && list.every((item, i) => item === before[i])
    out[section] = same ? before : list
    if (!same) changed = true
  }
  return changed ? out : prev
}

function sameItem(a: StatusItem, b: StatusItem): boolean {
  if (
    a.section !== b.section ||
    a.hostId !== b.hostId ||
    a.project !== b.project ||
    a.projectLabel !== b.projectLabel ||
    a.sortAt !== b.sortAt ||
    a.projectPinnedAt !== b.projectPinnedAt ||
    a.row.kind !== b.row.kind
  ) {
    return false
  }
  if (a.row.kind === 'session' && b.row.kind === 'session') {
    const before = a.row.stoppedTasks ?? []
    const after = b.row.stoppedTasks ?? []
    return (
      sameNode(a.row.node, b.row.node) &&
      before.length === after.length &&
      before.every((task, i) => task === after[i])
    )
  }
  if (a.row.kind === 'task' && b.row.kind === 'task') {
    const { origin: was } = a.row
    const { origin: now } = b.row
    return a.row.task === b.row.task && (was && now ? sameNode(was, now) : was === now)
  }
  return false
}

/** How many Active or Settled rows show at first, and how many more each "Show more" adds. */
export const STATUS_ROWS_SHOWN = 30

/** The sections whose rows are cut after `STATUS_ROWS_SHOWN`; what needs the user never is. */
const LIMITED_SECTIONS: ReadonlySet<StatusSection> = new Set(['active', 'settled'])

/** A section's rows as the list shows them: the first `limit` and the one in front. */
export function limitStatusItems(
  section: StatusSection,
  items: readonly StatusItem[],
  limit: number,
  shownId: string | null,
): { items: readonly StatusItem[]; hidden: number } {
  if (!LIMITED_SECTIONS.has(section) || items.length <= limit) {
    return { items, hidden: 0 }
  }
  const kept = items.filter(
    (item, index) => index < limit || (shownId !== null && itemHolds(item, shownId)),
  )
  return { items: kept, hidden: items.length - kept.length }
}
