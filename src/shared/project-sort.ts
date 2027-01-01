import { hasActiveBackgroundWork, isActivelyRunning, type SessionSummary } from './agent-host'
import { partitionProjectsByGroup, type ProjectGroup } from './project-groups'
import type { TaskSummary } from './workflow'

/** How the sidebar orders a host's non-pinned projects and No project group. */
export const PROJECT_SORT_MODES = ['manual', 'activity'] as const
export type ProjectSortMode = (typeof PROJECT_SORT_MODES)[number]

export function isProjectSortMode(value: unknown): value is ProjectSortMode {
  return value === 'manual' || value === 'activity'
}

/** Validates a persisted sidebar project sort mode, defaulting invalid or absent values to `manual`. */
export function readProjectSortMode(value: unknown): ProjectSortMode {
  return value === 'activity' ? 'activity' : 'manual'
}

/**
 * Reconciles the durable `settings.json` project sort preference (`appearance.projectSort`) with
 * the renderer's cached `view:v1` state on startup:
 * - Upgrades that had `view:v1.projectSort === 'activity'` before `appearance.projectSort` existed
 *   (`viewSynced === false`) preserve `'activity'` and request a one-time migration to settings.
 * - Once synced (or when settings already specify a non-default mode, or localStorage was cleared),
 *   `settings.json` is the source of truth.
 */
export function reconcileProjectSortPreference(params: {
  settingsSort: ProjectSortMode
  viewSort: ProjectSortMode | undefined
  viewSynced: boolean
}): { mode: ProjectSortMode; migrateToSettings: boolean } {
  if (!params.viewSynced && params.settingsSort === 'manual' && params.viewSort === 'activity') {
    return { mode: 'activity', migrateToSettings: true }
  }
  return { mode: params.settingsSort, migrateToSettings: false }
}

/**
 * Aggregated activity metrics for a project, No project group, or named project group.
 * Live attention and running flags derive purely from visible (non-archived, non-globally-pinned)
 * sessions and tasks, while `latestActivityAt` preserves real activity timestamps from archived
 * sessions/tasks so archiving never disturbs project recency order.
 */
export interface ProjectActivityMetrics {
  /** At least one visible item needs user action (approval, unseen error, or interrupted). */
  needsAttention: boolean
  /** At least one visible item is actively running, starting up, or keeping background work alive. */
  running: boolean
  /** At least one visible non-archived session or task belongs to this entry. */
  hasItems: boolean
  /**
   * Most recent real activity timestamp (ms) across visible and archived sessions/tasks (plus any
   * host-reported baseline), or 0 when the entry has no activity history.
   */
  latestActivityAt: number
}

export const EMPTY_PROJECT_ACTIVITY: ProjectActivityMetrics = {
  needsAttention: false,
  running: false,
  hasItems: false,
  latestActivityAt: 0,
}

/**
 * Priority tier used by activity project sorting:
 * - 3: needs user attention (waiting for approval/input, unseen error, or interrupted)
 * - 2: actively running (running turn, starting up, or background work)
 * - 1: idle with visible items or historical activity (ordered by latest activity timestamp)
 * - 0: empty with no activity history (sinks below active and recent entries)
 */
export type ProjectActivityTier = 0 | 1 | 2 | 3

export function projectActivityTier(metrics: ProjectActivityMetrics): ProjectActivityTier {
  if (metrics.needsAttention) return 3
  if (metrics.running) return 2
  if (metrics.hasItems || metrics.latestActivityAt > 0) return 1
  return 0
}

/** Minimal structural shape of a sidebar session tree node for activity summarization. */
export interface ProjectActivitySessionNode {
  summary: Pick<
    SessionSummary,
    | 'archivedAt'
    | 'origin'
    | 'status'
    | 'phase'
    | 'attention'
    | 'permissionCount'
    | 'directPermissionCount'
    | 'interrupted'
    | 'stillRunning'
    | 'updatedAt'
  >
  own: { permissionCount: number; running: boolean }
  children: readonly ProjectActivitySessionNode[]
  subagents: readonly Pick<
    SessionSummary,
    'archivedAt' | 'status' | 'phase' | 'stillRunning' | 'updatedAt' | 'interrupted'
  >[]
}

/** Minimal structural shape of a workflow task summary for activity summarization. */
export type ProjectActivityTask = Pick<
  TaskSummary,
  'archivedAt' | 'status' | 'needsYou' | 'error' | 'running' | 'updatedAt' | 'steps'
>

/**
 * Computes activity metrics across a project's (or No project's) session trees and tasks.
 * When `away` is true (offline host), live attention/running flags are suppressed while recency
 * and non-empty status remain intact. Archived items never raise attention/running/hasItems flags
 * and never use `archivedAt`, but preserve their original `updatedAt` (alongside optional
 * `baselineActivityAt` from the host) so archiving a session leaves project order stable.
 */
export function summarizeProjectActivity(
  nodes: readonly ProjectActivitySessionNode[],
  tasks: readonly ProjectActivityTask[] = [],
  options: { away?: boolean; baselineActivityAt?: number } = {},
): ProjectActivityMetrics {
  const away = options.away ?? false
  let needsAttention = false
  let running = false
  let hasItems = false
  let latestActivityAt =
    options.baselineActivityAt !== undefined && options.baselineActivityAt > 0
      ? options.baselineActivityAt
      : 0

  const touchTime = (updatedAt: number, interruptedAt?: number) => {
    const candidate = Math.max(updatedAt || 0, interruptedAt ?? 0)
    if (candidate > latestActivityAt) latestActivityAt = candidate
  }

  const walkArchived = (list: readonly ProjectActivitySessionNode[]) => {
    for (const node of list) {
      touchTime(node.summary.updatedAt, node.summary.interrupted?.at)
      for (const agent of node.subagents) {
        touchTime(agent.updatedAt, agent.interrupted?.at)
      }
      if (node.children.length > 0) walkArchived(node.children)
    }
  }

  const walk = (list: readonly ProjectActivitySessionNode[]) => {
    for (const node of list) {
      const { summary } = node
      if (summary.archivedAt != null) {
        touchTime(summary.updatedAt, summary.interrupted?.at)
        for (const agent of node.subagents) {
          touchTime(agent.updatedAt, agent.interrupted?.at)
        }
        if (node.children.length > 0) walkArchived(node.children)
        continue
      }
      hasItems = true
      touchTime(summary.updatedAt, summary.interrupted?.at)

      if (!away) {
        if (summary.origin === 'bot_work') {
          // Bot work sessions are read-only for users unless they carry direct non-tool waits,
          // errors, or restart interruptions; bot-managed waits count as running.
          if (
            (summary.directPermissionCount ?? 0) > 0 ||
            summary.attention === 'error' ||
            summary.interrupted != null
          ) {
            needsAttention = true
          }
          if (
            node.own.running ||
            isActivelyRunning(summary) ||
            summary.status === 'starting' ||
            hasActiveBackgroundWork(summary) ||
            node.own.permissionCount > 0
          ) {
            running = true
          }
        } else {
          if (
            node.own.permissionCount > 0 ||
            summary.permissionCount > 0 ||
            summary.attention === 'permission' ||
            summary.status === 'awaiting_permission' ||
            summary.attention === 'error' ||
            summary.interrupted != null
          ) {
            needsAttention = true
          }
          if (
            node.own.running ||
            isActivelyRunning(summary) ||
            summary.status === 'starting' ||
            hasActiveBackgroundWork(summary)
          ) {
            running = true
          }
        }
      }

      for (const agent of node.subagents) {
        touchTime(agent.updatedAt, agent.interrupted?.at)
        if (agent.archivedAt != null) continue
        if (
          !away &&
          (isActivelyRunning(agent) ||
            agent.status === 'starting' ||
            hasActiveBackgroundWork(agent))
        ) {
          running = true
        }
      }

      if (node.children.length > 0) walk(node.children)
    }
  }
  walk(nodes)

  for (const task of tasks) {
    touchTime(task.updatedAt)
    if (task.archivedAt != null) continue
    hasItems = true
    if (!away && task.status === 'running') {
      if (
        task.needsYou ||
        task.error ||
        task.steps.some((step) => step.state === 'needs_you' || step.state === 'error')
      ) {
        needsAttention = true
      } else {
        running = true
      }
    }
  }

  return { needsAttention, running, hasItems, latestActivityAt }
}

/** Combines activity metrics across member projects of a named project group. */
export function mergeProjectActivity(
  entries: readonly ProjectActivityMetrics[],
): ProjectActivityMetrics {
  let needsAttention = false
  let running = false
  let hasItems = false
  let latestActivityAt = 0
  for (const entry of entries) {
    if (entry.needsAttention) needsAttention = true
    if (entry.running) running = true
    if (entry.hasItems) hasItems = true
    if (entry.latestActivityAt > latestActivityAt) latestActivityAt = entry.latestActivityAt
  }
  return { needsAttention, running, hasItems, latestActivityAt }
}

export interface ScoredProjectEntry {
  key: string
  metrics: ProjectActivityMetrics
  /** Fallback tie-breaker preserving manual display order when activity is equal. */
  manualIndex: number
}

/**
 * Total ordering for activity-sorted sidebar project entries:
 * 1. Higher activity tier first (`needsAttention` > `running` > `hasItems` > empty)
 * 2. Most recent activity timestamp first (`latestActivityAt` descending)
 * 3. Original manual order (`manualIndex` ascending) so empty/equal entries stay stable
 * 4. Stable key comparison as final deterministic tie-breaker
 */
export function compareProjectActivity(a: ScoredProjectEntry, b: ScoredProjectEntry): number {
  const tierDiff = projectActivityTier(b.metrics) - projectActivityTier(a.metrics)
  if (tierDiff !== 0) return tierDiff
  if (a.metrics.latestActivityAt !== b.metrics.latestActivityAt) {
    return b.metrics.latestActivityAt - a.metrics.latestActivityAt
  }
  if (a.manualIndex !== b.manualIndex) return a.manualIndex - b.manualIndex
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
}

/** A top-level rendered entry inside a host's non-pinned Projects section. */
export type HostSidebarEntry<TProject> =
  | { kind: 'no-project'; key: string }
  | { kind: 'project'; key: string; project: TProject }
  | { kind: 'group'; key: string; group: ProjectGroup; projects: TProject[] }

export interface OrderHostSidebarItemsParams<
  TProject extends { path: string; groupId?: string | null },
> {
  mode: ProjectSortMode
  /** Unpinned, non-archived projects belonging to this host, in manual order. */
  projects: readonly TProject[]
  /** Named project groups on this host, in manual display order (empty when none exist). */
  groups: readonly ProjectGroup[]
  /** Whether the host's unpinned No project group has visible sessions and should be listed. */
  includeNoProject: boolean
  /** Stable sidebar key for this host's No project group. */
  noProjectKey: string
  /** Stable sidebar key builder for a named project group. */
  groupKey: (groupId: string) => string
  /** Activity metrics lookup for a project (only called when `mode === 'activity'`). */
  projectActivity?: (project: TProject) => ProjectActivityMetrics
  /** Activity metrics lookup for the No project group (only called when `mode === 'activity'`). */
  noProjectActivity?: () => ProjectActivityMetrics
}

/**
 * Orders a host's unpinned No project group, named project groups, and projects for both `manual`
 * and `activity` modes. The named groups always come last, so every row under a group's heading is
 * one of its own and no project in no group reads as a member of the group above it.
 *
 * - In `manual` mode, No project sits first (when visible), followed by ungrouped projects in manual
 *   order and groups in manual order.
 * - In `activity` mode, No project and the ungrouped projects compete by live activity, and so do
 *   the named groups below them (with their member projects sorted internally and metrics rolled up
 *   across members), so running or needs-attention work rises above idle entries in each part.
 */
export function orderHostSidebarItems<TProject extends { path: string; groupId?: string | null }>(
  params: OrderHostSidebarItemsParams<TProject>,
): HostSidebarEntry<TProject>[] {
  const {
    mode,
    projects,
    groups,
    includeNoProject,
    noProjectKey,
    groupKey,
    projectActivity,
    noProjectActivity,
  } = params

  if (mode === 'manual') {
    const out: HostSidebarEntry<TProject>[] = []
    if (includeNoProject) out.push({ kind: 'no-project', key: noProjectKey })
    if (groups.length === 0) {
      for (const project of projects) out.push({ kind: 'project', key: project.path, project })
      return out
    }
    const { grouped, ungrouped } = partitionProjectsByGroup(projects, groups)
    for (const project of ungrouped) {
      out.push({ kind: 'project', key: project.path, project })
    }
    for (const { group, projects: members } of grouped) {
      out.push({ kind: 'group', key: groupKey(group.id), group, projects: members })
    }
    return out
  }

  const scored: Array<ScoredProjectEntry & { entry: HostSidebarEntry<TProject> }> = []
  let manualIndex = 0

  if (includeNoProject) {
    scored.push({
      key: noProjectKey,
      metrics: noProjectActivity?.() ?? EMPTY_PROJECT_ACTIVITY,
      manualIndex: manualIndex++,
      entry: { kind: 'no-project', key: noProjectKey },
    })
  }

  if (groups.length === 0) {
    for (const project of projects) {
      scored.push({
        key: project.path,
        metrics: projectActivity?.(project) ?? EMPTY_PROJECT_ACTIVITY,
        manualIndex: manualIndex++,
        entry: { kind: 'project', key: project.path, project },
      })
    }
  } else {
    const { grouped, ungrouped } = partitionProjectsByGroup(projects, groups)
    for (const { group, projects: members } of grouped) {
      const scoredMembers = members.map((project, memberIndex) => ({
        key: project.path,
        metrics: projectActivity?.(project) ?? EMPTY_PROJECT_ACTIVITY,
        manualIndex: memberIndex,
        project,
      }))
      scoredMembers.sort(compareProjectActivity)
      const groupMetrics = mergeProjectActivity(scoredMembers.map((member) => member.metrics))
      const key = groupKey(group.id)
      scored.push({
        key,
        metrics: groupMetrics,
        manualIndex: manualIndex++,
        entry: {
          kind: 'group',
          key,
          group,
          projects: scoredMembers.map((member) => member.project),
        },
      })
    }
    for (const project of ungrouped) {
      scored.push({
        key: project.path,
        metrics: projectActivity?.(project) ?? EMPTY_PROJECT_ACTIVITY,
        manualIndex: manualIndex++,
        entry: { kind: 'project', key: project.path, project },
      })
    }
  }

  scored.sort(
    (a, b) =>
      Number(a.entry.kind === 'group') - Number(b.entry.kind === 'group') ||
      compareProjectActivity(a, b),
  )
  return scored.map((item) => item.entry)
}

/**
 * Encodes a host's ordered sidebar entries into a flat primitive string list suitable for shallow
 * Zustand selector comparison so session heartbeats that do not alter project order skip renders.
 */
export function encodeHostSidebarOrder<TProject extends { path: string }>(
  entries: readonly HostSidebarEntry<TProject>[],
): string[] {
  const tokens: string[] = []
  for (const entry of entries) {
    if (entry.kind === 'no-project') {
      tokens.push('n')
    } else if (entry.kind === 'project') {
      tokens.push(`p\0${entry.project.path}`)
    } else {
      tokens.push(`g\0${entry.group.id}`)
      for (const project of entry.projects) {
        tokens.push(`m\0${project.path}`)
      }
    }
  }
  return tokens
}

/**
 * Reconstructs typed `HostSidebarEntry` objects from tokens produced by `encodeHostSidebarOrder`
 * against the latest project and group lists.
 */
export function decodeHostSidebarOrder<TProject extends { path: string }>(
  tokens: readonly string[],
  projects: readonly TProject[],
  groups: readonly ProjectGroup[],
  noProjectKey: string,
  groupKey: (groupId: string) => string,
): HostSidebarEntry<TProject>[] {
  const projectByPath = new Map(projects.map((project) => [project.path, project]))
  const groupById = new Map(groups.map((group) => [group.id, group]))
  const entries: HostSidebarEntry<TProject>[] = []
  let activeGroup: Extract<HostSidebarEntry<TProject>, { kind: 'group' }> | null = null

  for (const token of tokens) {
    if (token === 'n') {
      activeGroup = null
      entries.push({ kind: 'no-project', key: noProjectKey })
    } else if (token.startsWith('p\0')) {
      activeGroup = null
      const project = projectByPath.get(token.slice(2))
      if (project) entries.push({ kind: 'project', key: project.path, project })
    } else if (token.startsWith('g\0')) {
      const groupId = token.slice(2)
      const group = groupById.get(groupId)
      if (group) {
        activeGroup = { kind: 'group', key: groupKey(group.id), group, projects: [] }
        entries.push(activeGroup)
      } else {
        activeGroup = null
      }
    } else if (token.startsWith('m\0') && activeGroup) {
      const project = projectByPath.get(token.slice(2))
      if (project) activeGroup.projects.push(project)
    }
  }

  return entries
}
