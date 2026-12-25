import type { TFunction } from 'i18next'
import {
  COLLAPSED_FOLDER_PRIORITY,
  collectCollapsedFolderStatus,
  type CollapsedFolderBackground,
  type CollapsedFolderIndicatorKind,
  type CollapsedFolderStatusCounts,
} from '@shared/sidebar-collapsed'
import type { TaskSummary } from '@shared/workflow'
import type { SessionNode } from '@renderer/stores/sessions'
import type { RowStatus } from './row-status'

export type FolderIndicatorKind = CollapsedFolderIndicatorKind
export type FolderStatusCounts = CollapsedFolderStatusCounts

export interface FolderStatus {
  /** Highest-priority status represented by the collapsed folder indicator. */
  kind: FolderIndicatorKind
  /** Non-archived session and task counts hidden inside the folder, bucketed by highest priority. */
  counts: FolderStatusCounts
  /** Aggregated background work across sessions and sub-agents inside the folder. */
  background: CollapsedFolderBackground | null
  /** True when at least one hidden session or task is waiting for user approval. */
  hasWaiting: boolean
  /** True when at least one hidden session, sub-agent, or task is actively or background running. */
  hasRunning: boolean
  /** RowStatus projection for rendering with SessionIndicator when a single slot suffices. */
  row: RowStatus
}

/**
 * Collects non-archived session, sub-agent, and task counts inside a project folder (walking
 * sub-sessions). Returns null while its host is unreachable or when no item is active or needs
 * attention.
 */
export function folderStatusCounts(
  nodes: readonly SessionNode[],
  {
    away = false,
    tasks = [],
  }: {
    away?: boolean
    tasks?: readonly TaskSummary[]
  } = {},
): FolderStatusCounts | null {
  return collectCollapsedFolderStatus(nodes, { away, tasks })?.counts ?? null
}

/**
 * Aggregated status for a project folder header. Returns null while the folder is expanded, while
 * its host is unreachable, or when no session or task inside is running or needs attention. `row`
 * names the one state a folded row shows: waiting, then failed, then running work, then unread.
 */
export function collapsedFolderStatus(
  nodes: readonly SessionNode[],
  {
    collapsed,
    away = false,
    tasks = [],
  }: {
    collapsed: boolean
    away?: boolean
    tasks?: readonly TaskSummary[]
  },
): FolderStatus | null {
  if (!collapsed || away) return null

  const collected = collectCollapsedFolderStatus(nodes, { away, tasks })
  if (!collected) return null

  const activeRunning = collected.counts.running > 0 || collected.hasConcurrentRunning
  const starting = !activeRunning && collected.counts.starting > 0
  const background =
    !activeRunning &&
    !starting &&
    (collected.counts.background > 0 || collected.counts.scheduled > 0)
      ? collected.background
      : null

  return {
    kind: collected.kind,
    counts: collected.counts,
    background: collected.background,
    hasWaiting: collected.hasWaiting,
    hasRunning: collected.hasRunning,
    row: {
      waiting: collected.counts.waiting,
      failed: collected.counts.failed > 0,
      running: activeRunning,
      interrupted: !collected.hasRunning && collected.counts.interrupted > 0,
      background,
      starting,
      unread: !collected.hasRunning && collected.counts.unread > 0,
    },
  }
}

function primaryText(t: TFunction<'sidebar'>, kind: FolderIndicatorKind, count: number): string {
  switch (kind) {
    case 'waiting':
      return t('folderStatus.waiting', { count })
    case 'running':
      return t('folderStatus.running', { count })
    case 'starting':
      return t('folderStatus.starting', { count })
    case 'background':
      return t('folderStatus.background', { count })
    case 'scheduled':
      return t('folderStatus.scheduled', { count })
    case 'failed':
      return t('folderStatus.failed', { count })
    case 'interrupted':
      return t('folderStatus.interrupted', { count })
    case 'unread':
      return t('folderStatus.unread', { count })
  }
}

function shortText(t: TFunction<'sidebar'>, kind: FolderIndicatorKind, count: number): string {
  switch (kind) {
    case 'waiting':
      return t('folderStatus.short.waiting', { count })
    case 'running':
      return t('folderStatus.short.running', { count })
    case 'starting':
      return t('folderStatus.short.starting', { count })
    case 'background':
      return t('folderStatus.short.background', { count })
    case 'scheduled':
      return t('folderStatus.short.scheduled', { count })
    case 'failed':
      return t('folderStatus.short.failed', { count })
    case 'interrupted':
      return t('folderStatus.short.interrupted', { count })
    case 'unread':
      return t('folderStatus.short.unread', { count })
  }
}

/**
 * Concise localized summary for the collapsed folder tooltip and indicator aria-label, ordered by
 * status priority.
 */
export function folderStatusText(
  t: TFunction<'sidebar'>,
  counts: Partial<FolderStatusCounts> &
    Pick<
      FolderStatusCounts,
      'waiting' | 'failed' | 'running' | 'interrupted' | 'starting' | 'unread'
    >,
): string {
  const parts: string[] = []
  for (const kind of COLLAPSED_FOLDER_PRIORITY) {
    const count = counts[kind] ?? 0
    if (count <= 0) continue
    parts.push(parts.length === 0 ? primaryText(t, kind, count) : shortText(t, kind, count))
  }
  return parts.join(t('folderStatus.separator'))
}
