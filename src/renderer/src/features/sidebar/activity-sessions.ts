import type { TFunction } from 'i18next'
import { isActivelyRunning, type Project, type SessionSummary } from '@shared/agent-host'
import { projectNameHints } from '@renderer/features/session/project-names'
import { hostPath } from '@renderer/lib/host-paths'
import {
  activeProjects,
  findProjectForSession,
  isSessionInArchivedProject,
} from '@renderer/stores/projects'
import { activeActivityTree, hostOfSession, type SessionNode } from '@renderer/stores/sessions'
import { rowStatus, type RowStatus } from './row-status'

/**
 * Activity priority buckets for the sidebar Activity view:
 * - `waiting`: sessions awaiting user approval or input (always pinned to the top)
 * - `interrupted`: sessions interrupted while running by a restart, update, or crash
 * - `running`: sessions actively running a turn or starting up
 * - `background`: sessions idle between turns with background commands, sub-agents, monitors, or schedules
 * - `completed`: sessions that finished in the background and still have unread replies
 */
export type ActivityBucket = 'waiting' | 'interrupted' | 'running' | 'background' | 'completed'

const BUCKET_RANK: Record<ActivityBucket, number> = {
  waiting: 0,
  interrupted: 1,
  running: 2,
  background: 3,
  completed: 4,
}

export interface ActivitySession {
  node: SessionNode
  bucket: ActivityBucket
  status: RowStatus
  hostId: string | null
  /** Display name for the owning project (with disambiguating hint if duplicated), or null for No project. */
  projectName: string | null
  /** Most recent update timestamp across the session and its active sub-sessions. */
  updatedAt: number
}

export interface ActivityCounts {
  waiting: number
  interrupted: number
  running: number
  background: number
  completed: number
  total: number
}

function hasWaitingSummary(summary: SessionSummary): boolean {
  return (
    summary.permissionCount > 0 ||
    summary.attention === 'permission' ||
    summary.status === 'awaiting_permission'
  )
}

function hasRunningSubagent(node: SessionNode): boolean {
  if (
    node.subagents.some(
      (agent) => !agent.archivedAt && (isActivelyRunning(agent) || agent.status === 'starting'),
    )
  ) {
    return true
  }
  return node.children.some((child) => !child.summary.archivedAt && hasRunningSubagent(child))
}

function activeUpdatedAt(node: SessionNode): number {
  let latest = Math.max(node.summary.updatedAt, node.summary.interrupted?.at ?? 0)
  for (const child of node.children) {
    if (child.summary.archivedAt != null) continue
    const childLatest = Math.max(child.summary.updatedAt, child.summary.interrupted?.at ?? 0)
    if (childLatest > latest) latest = childLatest
  }
  return latest
}

function pathLeafName(path: string): string | null {
  const clean = hostPath(path).replace(/[\\/]+$/, '')
  if (!clean) return null
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  return slash >= 0 ? clean.slice(slash + 1) || null : clean
}

function resolveProjectName(
  summary: SessionSummary,
  projects: readonly Project[],
  hints: ReadonlyMap<string, string>,
): string | null {
  if (summary.scratch) return null
  const project = findProjectForSession(projects, summary)
  if (!project) return pathLeafName(summary.projectPath)
  const hint = hints.get(project.path)
  return hint ? `${project.name} · ${hint}` : project.name
}

function isNodeShown(
  summary: SessionSummary,
  subagents: readonly SessionSummary[] | undefined,
  activeIds?: ReadonlySet<string>,
): boolean {
  if (!activeIds || activeIds.size === 0) return false
  if (activeIds.has(summary.id)) return true
  return subagents?.some((agent) => activeIds.has(agent.id)) ?? false
}

function isUnreadCompletedSummary(
  summary: SessionSummary,
  subagents: readonly SessionSummary[] | undefined,
  activeIds?: ReadonlySet<string>,
): boolean {
  return (
    summary.archivedAt == null &&
    summary.attention === 'unread' &&
    summary.status !== 'failed' &&
    !isNodeShown(summary, subagents, activeIds)
  )
}

function hasUnreadCompleted(node: SessionNode, activeIds?: ReadonlySet<string>): boolean {
  if (isUnreadCompletedSummary(node.summary, node.subagents, activeIds)) return true
  return node.children.some((child) =>
    isUnreadCompletedSummary(child.summary, child.subagents, activeIds),
  )
}

function hasInterrupted(node: SessionNode): boolean {
  if (node.summary.archivedAt == null && node.summary.interrupted != null) return true
  return node.children.some(
    (child) => child.summary.archivedAt == null && child.summary.interrupted != null,
  )
}

/**
 * Classifies a top-level session tree node for the Activity view using `rowStatus(node, true)`.
 * Returns null for archived, idle read, or currently viewed completed sessions so only active,
 * interrupted-by-restart, or unread recently completed sessions appear.
 */
export function classifyActivityNode(
  node: SessionNode,
  activeIds?: ReadonlySet<string>,
): { bucket: ActivityBucket; status: RowStatus } | null {
  if (node.summary.archivedAt != null) return null
  const status = rowStatus(node, true)
  const waitingChild = node.children.some(
    (child) => child.summary.archivedAt == null && hasWaitingSummary(child.summary),
  )
  if (status.waiting > 0 || hasWaitingSummary(node.summary) || waitingChild) {
    return { bucket: 'waiting', status }
  }
  const startingChild = node.children.some(
    (child) => child.summary.archivedAt == null && child.summary.status === 'starting',
  )
  if (status.running || status.starting || startingChild) {
    return { bucket: 'running', status }
  }
  if (status.interrupted || hasInterrupted(node)) {
    return { bucket: 'interrupted', status }
  }
  if (status.background !== null || hasRunningSubagent(node)) {
    return { bucket: 'background', status }
  }
  if (hasUnreadCompleted(node, activeIds)) {
    return { bucket: 'completed', status }
  }
  return null
}

/**
 * Selects and sorts non-archived active and recently completed unread sessions across this
 * computer and connected remote hosts: waiting for approval/reply first, then running/starting,
 * then background tasks, then recently completed unread sessions, newest first within each tier.
 */
export function activitySessions(
  byId: Record<string, SessionSummary>,
  projects: readonly Project[],
  options?: {
    hosts?: readonly (string | null)[] | null
    away?: readonly string[]
    activeIds?: ReadonlySet<string> | readonly string[]
  },
): ActivitySession[] {
  const hosts = options?.hosts ?? null
  const away = options?.away ?? []
  const activeIds = options?.activeIds
    ? options.activeIds instanceof Set
      ? options.activeIds
      : new Set(options.activeIds)
    : undefined
  const visible = activeProjects(projects)
  const hints = projectNameHints(visible)
  const items: ActivitySession[] = []

  for (const node of activeActivityTree(byId)) {
    const hostId = hostOfSession(node.summary)
    if (hosts ? !hosts.includes(hostId) : hostId !== null) continue
    if (hostId !== null && away.includes(hostId)) continue
    if (isSessionInArchivedProject(node.summary, projects)) continue

    const classified = classifyActivityNode(node, activeIds)
    if (!classified) continue

    items.push({
      node,
      bucket: classified.bucket,
      status: classified.status,
      hostId,
      projectName: resolveProjectName(node.summary, projects, hints),
      updatedAt: activeUpdatedAt(node),
    })
  }

  return items.sort(
    (a, b) =>
      BUCKET_RANK[a.bucket] - BUCKET_RANK[b.bucket] ||
      b.updatedAt - a.updatedAt ||
      (a.node.summary.id < b.node.summary.id ? -1 : a.node.summary.id > b.node.summary.id ? 1 : 0),
  )
}

/** Collects all non-archived unread session IDs (top-level and sub-sessions) across `items`. */
export function collectUnreadSessionIds(
  items: readonly Pick<ActivitySession, 'node'>[],
  activeIds?: ReadonlySet<string>,
): string[] {
  const ids: string[] = []
  for (const { node } of items) {
    if (isUnreadCompletedSummary(node.summary, node.subagents, activeIds)) {
      ids.push(node.summary.id)
    }
    for (const child of node.children) {
      if (isUnreadCompletedSummary(child.summary, child.subagents, activeIds)) {
        ids.push(child.summary.id)
      }
    }
  }
  return ids
}

/**
 * Session IDs to mark read when opening a row in the Recently completed section: clears the opened
 * session itself when unread, or falls back to unread sub-sessions if a collapsed parent rolled
 * them up while already read itself.
 */
export function unreadIdsForOpen(
  item: Pick<ActivitySession, 'node'>,
  opened: Pick<SessionSummary, 'id' | 'attention'>,
  activeIds?: ReadonlySet<string>,
): string[] {
  if (opened.attention === 'unread') return [opened.id]
  if (opened.id === item.node.summary.id) {
    return collectUnreadSessionIds([item], activeIds)
  }
  return []
}

/** Collects all non-archived interrupted session IDs (top-level and sub-sessions) across `items`. */
export function collectInterruptedSessionIds(
  items: readonly Pick<ActivitySession, 'node'>[],
): string[] {
  const ids: string[] = []
  for (const { node } of items) {
    if (node.summary.archivedAt == null && node.summary.interrupted != null) {
      ids.push(node.summary.id)
    }
    for (const child of node.children) {
      if (child.summary.archivedAt == null && child.summary.interrupted != null) {
        ids.push(child.summary.id)
      }
    }
  }
  return ids
}

/** Counts activity sessions per bucket and overall. */
export function countActivitySessions(
  items: readonly Pick<ActivitySession, 'bucket'>[],
): ActivityCounts {
  let waiting = 0
  let interrupted = 0
  let running = 0
  let background = 0
  let completed = 0
  for (const item of items) {
    if (item.bucket === 'waiting') waiting++
    else if (item.bucket === 'interrupted') interrupted++
    else if (item.bucket === 'running') running++
    else if (item.bucket === 'background') background++
    else completed++
  }
  return {
    waiting,
    interrupted,
    running,
    background,
    completed,
    total: waiting + interrupted + running + background + completed,
  }
}

/** Strongest indicator tone for the sidebar Activity button dot, or null when idle. */
export function activityButtonTone(counts: ActivityCounts): ActivityBucket | null {
  if (counts.waiting > 0) return 'waiting'
  if (counts.interrupted > 0) return 'interrupted'
  if (counts.running > 0) return 'running'
  if (counts.completed > 0) return 'completed'
  if (counts.background > 0) return 'background'
  return null
}

/** Formats the secondary project / host context line shown under an Activity view session row. */
export function activityContextText(
  item: Pick<ActivitySession, 'projectName'>,
  options: {
    noProjectLabel: string
    hostName?: string | null
    showHost: boolean
    separator: string
  },
): string {
  const project = item.projectName ?? options.noProjectLabel
  if (options.showHost && options.hostName) {
    return `${project}${options.separator}${options.hostName}`
  }
  return project
}

/** Concise localized summary of active and completed unread sessions for tooltips and a11y. */
export function activitySummaryText(
  t: TFunction<'sidebar'>,
  counts: ActivityCounts,
): string | null {
  const parts: string[] = []
  if (counts.waiting > 0) parts.push(t('activity.waitingCount', { count: counts.waiting }))
  if (counts.interrupted > 0) {
    parts.push(t('activity.interruptedCount', { count: counts.interrupted }))
  }
  if (counts.running > 0) parts.push(t('activity.runningCount', { count: counts.running }))
  if (counts.background > 0) parts.push(t('activity.backgroundCount', { count: counts.background }))
  if (counts.completed > 0) parts.push(t('activity.completedCount', { count: counts.completed }))
  return parts.length > 0 ? parts.join(t('activity.separator')) : null
}

/** Accessible label combining the localized Search action name with the platform shortcut. */
export function searchButtonLabel(searchLabel: string, shortcut: string): string {
  return shortcut ? `${searchLabel} ${shortcut}` : searchLabel
}
