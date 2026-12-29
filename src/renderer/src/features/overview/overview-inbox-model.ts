// Unified 3-group Inbox projection (`waiting`, `news`, `seen`) for the Overview/Inbox switcher.
// Shares canonical target deduplication with `useOverviewModel` and `useOverviewNavBadge` so the
// sidebar badge, Away card, Overview waiting rows, TopBar Inbox pill, and Inbox Waiting group
// always agree on the exact same count.

import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { SessionSummary } from '@shared/agent-host'
import type { BotView } from '@shared/bots'
import { partitionInboxSenders, type InboxVisualKind } from '@shared/inbox-groups'
import { getProjectOwnershipIndex } from '@shared/project-ownership'
import { formatCjkBoundaries } from '@shared/overview-flow'
import type { RoutineView } from '@shared/routines'
import type { AgentId } from '@shared/thread'
import type { TaskSummary } from '@shared/workflow'
import type { InboxRequestItem } from '@renderer/features/inbox/requests-model'
import { useInboxUiStore } from '@renderer/features/inbox/inbox-store'
import {
  isInboxItemSessionArchived,
  useInboxSenders,
  type InboxSenderRow,
} from '@renderer/features/inbox/senders-model'
import { projectNameHints } from '@renderer/features/session/project-names'
import { hostPath } from '@renderer/lib/host-paths'
import { useBotsStore } from '@renderer/stores/bots'
import { useOtherHosts } from '@renderer/stores/hosts'
import { isProjectArchived, useProjectsStore } from '@renderer/stores/projects'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { useHostName } from '@renderer/stores/window-host'
import {
  buildTaskStepSessionMap,
  canonicalWaitingKeyForRequest,
  canonicalWaitingKeyForSender,
  NO_PROJECT_GROUP_KEY,
  type OverviewModel,
  type OverviewWorkItem,
} from './overview-model'

export type OverviewInboxGroupId = 'waiting' | 'news' | 'seen'
export type OverviewInboxReaderKind = 'request' | 'task' | 'inbox' | 'routine' | 'session'

export interface OverviewInboxItem {
  /** Stable canonical key (`session:<rootId>`, `task:<id>`, `routine:<id>`, `inbox:<senderKey>`). */
  key: string
  group: OverviewInboxGroupId
  readerKind: OverviewInboxReaderKind
  /** Linked Inbox sender key when backed by an `InboxSenderRow`, used for selection & toast sync. */
  senderKey: string | null
  projectKey: string
  projectName: string | null
  hostId: string | null
  agentId: AgentId | null
  bot: BotView | null
  botName: string | null
  task: TaskSummary | null
  routine: RoutineView | null
  session: SessionSummary | null
  /** Top-priority blocking request for this target (permission / question / decision / plan / suggestion). */
  primaryRequest: InboxRequestItem | null
  /** All blocking requests associated with this canonical target. */
  allRequests: InboxRequestItem[]
  /** Linked non-blocking Inbox sender row, if any. */
  sender: InboxSenderRow | null
  /** Linked Overview work item when present. */
  workItem: OverviewWorkItem | null
  /** Display title (line 1 of the list row and heading of the reader). */
  headline: string
  /** Display name of the originating session, workflow, Bot, or routine. */
  sourceName: string
  /** Secondary subtitle (line 2 of the list row). */
  subtitle: string
  timestamp: number
  isSnoozed: boolean
  laterAt: number | null
  isUnread: boolean
  isMuted: boolean
  isArchivedSession: boolean
  visualKind: 'request' | 'task' | 'routine' | InboxVisualKind
}

export interface OverviewInboxProjectOption {
  key: string
  name: string | null
  isNoProject: boolean
  count: number
}

export interface OverviewInboxModel {
  waiting: OverviewInboxItem[]
  news: OverviewInboxItem[]
  seen: OverviewInboxItem[]
  /** Flat visual order matching Waiting -> New -> Seen (omitting collapsed Seen when requested). */
  ordered: OverviewInboxItem[]
  byKey: ReadonlyMap<string, OverviewInboxItem>
  bySenderKey: ReadonlyMap<string, OverviewInboxItem>
  /** Distinct project filter options across all unfiltered Inbox items. */
  projects: OverviewInboxProjectOption[]
  /** Global deduplicated waiting count (unfiltered by project). */
  totalWaitingCount: number
  /** Global unread count in New messages (unfiltered by project). */
  totalUnreadNewsCount: number
  /** Total count of items across all three groups (unfiltered by project). */
  totalCount: number
  /** True when a specific project filter is active (scoped actions must not affect hidden items). */
  isFiltered: boolean
  /** True once `agentInbox` has loaded its initial snapshot. */
  loaded: boolean
}

function pathLeaf(p: string | null | undefined): string | null {
  if (!p) return null
  const clean = hostPath(p).replace(/[\\/]+$/, '')
  if (!clean) return null
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  return slash >= 0 ? clean.slice(slash + 1) || null : clean
}

function requestPriority(req: InboxRequestItem): number {
  if (req.source === 'entry') {
    if (req.requestKind === 'permission') return 0
    if (req.requestKind === 'question' || req.requestKind === 'decision') return 1
    if (req.requestKind === 'plan' || req.requestKind === 'form') return 2
    return 3
  }
  if (req.source === 'suggestion') return 4
  if (req.source === 'loading') return 5
  return 6
}

function requestHeadline(req: InboxRequestItem, fallback: string): string {
  if (req.source === 'entry') {
    const entry = req.entry
    if (entry.kind === 'tool' || entry.kind === 'bot_work_request') {
      const perm = entry.permission
      if (perm?.questions && perm.questions.length > 0 && perm.questions[0]?.question) {
        return perm.questions[0].question.trim()
      }
      const desc = entry.kind === 'tool' ? entry.description?.trim() : entry.reason?.trim()
      if (desc) return desc
    }
    if (entry.kind === 'decision' && entry.title.trim()) {
      return entry.title.trim()
    }
  }
  return req.title.trim() || fallback
}

function workflowWaitingHeadline(
  task: TaskSummary,
  t: ReturnType<typeof useTranslation<'overview'>>['t'],
): string {
  const errorStep = task.steps.find((s) => s.state === 'error')
  if (errorStep) {
    const step = errorStep.displayName ?? errorStep.name
    return formatCjkBoundaries((slot) => t('overview.status.stepError', { step: slot(step) }))
  }
  const waitStep = task.steps.find((s) => s.state === 'needs_you')
  if (waitStep) {
    const step = waitStep.displayName ?? waitStep.name
    if (waitStep.mode === 'review') {
      return formatCjkBoundaries((slot) => t('overview.status.stepReview', { step: slot(step) }))
    }
    return formatCjkBoundaries((slot) => t('overview.status.stepWaiting', { step: slot(step) }))
  }
  return task.title
}

export function useOverviewInboxModel(
  overviewModel: OverviewModel,
  requests: readonly InboxRequestItem[],
  projectFilter: string | null,
): OverviewInboxModel {
  const { t } = useTranslation('overview')
  const { senders, loaded } = useInboxSenders()
  const heldNewsSenderKey = useInboxUiStore((s) => s.heldNewsSenderKey)
  const seenCollapsed = useInboxUiStore((s) => s.seenCollapsed)
  const sentReplies = useInboxUiStore((s) => s.sentReplies)
  const sessionsById = useSessionsStore((s) => s.byId)
  const tasksById = useTasksStore((s) => s.summaries)
  const botsById = useBotsStore((s) => s.byId)
  const projects = useProjectsStore((s) => s.projects)
  const otherHosts = useOtherHosts()
  const hostName = useHostName()

  return useMemo(() => {
    const ownership = getProjectOwnershipIndex(projects)
    const visibleProjects = projects.filter((p) => !isProjectArchived(p))
    const hints = projectNameHints(visibleProjects)
    const multiHost = otherHosts.length > 0

    const resolveProject = (
      projectPath: string | null | undefined,
      scratch?: boolean,
      projectOwner?: string,
    ): { key: string; name: string | null } => {
      if (scratch || !projectPath) return { key: NO_PROJECT_GROUP_KEY, name: null }
      const owner = projectOwner
        ? ownership.ownerForSession({ projectPath, projectOwner, scratch: false })
        : ownership.ownerForPath(projectPath)
      if (!owner) {
        const leaf = pathLeaf(projectPath)
        return leaf
          ? { key: `path:${projectPath}`, name: leaf }
          : { key: NO_PROJECT_GROUP_KEY, name: null }
      }
      const hint = hints.get(owner.path)
      return {
        key: owner.path,
        name: hint ? `${owner.name} · ${hint}` : owner.name,
      }
    }

    const taskIdByStepSession = buildTaskStepSessionMap(tasksById)

    // Index blocking requests by canonical waiting key, ordered by priority then recency.
    const requestsByCanonicalKey = new Map<string, InboxRequestItem[]>()
    for (const req of requests) {
      const cKey = canonicalWaitingKeyForRequest(req, sessionsById, taskIdByStepSession)
      let list = requestsByCanonicalKey.get(cKey)
      if (!list) {
        list = []
        requestsByCanonicalKey.set(cKey, list)
      }
      list.push(req)
    }
    for (const list of requestsByCanonicalKey.values()) {
      list.sort((a, b) => requestPriority(a) - requestPriority(b) || b.askedAt - a.askedAt)
    }

    // Index Inbox senders by canonical key (keeping strongest waiting sender on collision).
    const senderByCanonicalKey = new Map<string, InboxSenderRow>()
    for (const sender of senders) {
      const cKey = canonicalWaitingKeyForSender(sender, sessionsById, taskIdByStepSession)
      const prev = senderByCanonicalKey.get(cKey)
      if (!prev || (sender.hasHandOff && !sender.isMuted && !(prev.hasHandOff && !prev.isMuted))) {
        senderByCanonicalKey.set(cKey, sender)
      }
    }

    const sep = t('inbox.meta.sep')
    const formatSubtitle = (
      parts: ReadonlyArray<string | null | undefined>,
      fallback: string,
    ): string => {
      const clean = parts.map((p) => p?.trim()).filter((p): p is string => Boolean(p))
      return clean.length > 0 ? clean.join(sep) : fallback
    }

    // 1. Build Waiting group strictly 1:1 from `overviewModel.waitingItems` (same deduped set as
    //    sidebar badge, Away card, Overview list, and TopBar Inbox pill).
    const allWaiting: OverviewInboxItem[] = []
    const waitingCanonicalKeys = new Set<string>()
    const waitingSenderKeys = new Set<string>()

    for (const w of overviewModel.waitingItems) {
      waitingCanonicalKeys.add(w.key)
      const matchedReqs = requestsByCanonicalKey.get(w.key) ?? []
      const entryOrLoadingReq = matchedReqs.find((r) => r.source !== 'task') ?? null
      const taskReq = matchedReqs.find((r) => r.source === 'task') ?? null
      const sender = w.inboxSender ?? senderByCanonicalKey.get(w.key) ?? null
      if (sender) waitingSenderKeys.add(sender.key)

      const session =
        w.activitySession?.node.summary ??
        w.idleNode?.summary ??
        sender?.session ??
        entryOrLoadingReq?.summary ??
        null
      const task = w.activityTask?.task ?? sender?.task ?? taskReq?.task ?? null
      const routine = w.routine ?? sender?.routine ?? null
      const bot =
        w.bot ?? sender?.bot ?? (session?.bot?.botId ? (botsById[session.bot.botId] ?? null) : null)
      const botName = w.botName ?? bot?.name ?? session?.bot?.botName ?? null
      const hostLabel = multiHost || w.hostId !== null ? hostName(w.hostId) : null

      let readerKind: OverviewInboxReaderKind
      let primaryRequest: InboxRequestItem | null = null
      let headline: string
      let visualKind: OverviewInboxItem['visualKind']

      if (entryOrLoadingReq) {
        readerKind = 'request'
        primaryRequest = entryOrLoadingReq
        headline = requestHeadline(entryOrLoadingReq, w.title)
        visualKind = 'request'
      } else if (w.kind === 'flow' && task && (task.needsYou || task.error || taskReq !== null)) {
        readerKind = 'task'
        primaryRequest = taskReq
        headline = workflowWaitingHeadline(task, t)
        visualKind = 'task'
      } else if (
        sender &&
        (sender.hasHandOff ||
          sender.latest ||
          sender.dueReminder ||
          sender.pendingDeliveries.length > 0)
      ) {
        readerKind = 'inbox'
        headline = sender.headline
        visualKind = sender.visualKind
      } else if (w.kind === 'flow' && task) {
        readerKind = 'task'
        headline = workflowWaitingHeadline(task, t)
        visualKind = 'task'
      } else if (w.kind === 'time' && routine) {
        readerKind = 'routine'
        headline =
          routine.unseen.failed > 1
            ? `${routine.name} · ${t('overview.status.failedTimes', { count: routine.unseen.failed })}`
            : routine.name
        visualKind = 'routine'
      } else {
        readerKind = 'session'
        headline = w.title
        visualKind = 'hand'
      }

      const subtitle =
        w.kind === 'time'
          ? formatSubtitle([t('inbox.meta.routine'), hostLabel ?? w.projectName], w.title)
          : w.kind === 'flow' && task
            ? formatSubtitle([task.title, w.projectName ?? hostLabel], task.workflowName)
            : formatSubtitle(
                [
                  w.title,
                  w.projectName ??
                    (botName ? t('inbox.meta.botWork', { name: botName }) : hostLabel),
                ],
                w.title,
              )

      const timestamp = Math.max(w.updatedAt, primaryRequest?.askedAt ?? 0, sender?.latestAt ?? 0)

      allWaiting.push({
        key: w.key,
        group: 'waiting',
        readerKind,
        senderKey: sender?.key ?? null,
        projectKey: w.projectKey,
        projectName: w.projectName,
        hostId: w.hostId,
        agentId: w.agentId ?? sender?.agentId ?? null,
        bot,
        botName,
        task,
        routine,
        session,
        primaryRequest,
        allRequests: matchedReqs,
        sender,
        workItem: w,
        headline,
        sourceName: w.title,
        subtitle,
        timestamp,
        isSnoozed: false,
        laterAt: null,
        isUnread: true,
        isMuted: false,
        isArchivedSession: isInboxItemSessionArchived(session, sender?.latest),
        visualKind,
      })
    }

    // 2. Partition remaining Inbox senders into `news` and `seen` (snoozed `later` items sit inside
    //    `seen` with an explicit clock + wake-time badge so the layout stays strictly 3 groups).
    const remainingSenders = senders.filter((sender) => {
      if (waitingSenderKeys.has(sender.key)) return false
      const cKey = canonicalWaitingKeyForSender(sender, sessionsById, taskIdByStepSession)
      if (waitingCanonicalKeys.has(cKey)) return false
      return true
    })

    const partitioned = partitionInboxSenders(remainingSenders, {
      heldNewsKey: heldNewsSenderKey,
      seenCollapsed: false,
    })

    const mapSenderItem = (sender: InboxSenderRow, group: 'news' | 'seen'): OverviewInboxItem => {
      const cKey = canonicalWaitingKeyForSender(sender, sessionsById, taskIdByStepSession)
      const isSnoozed = sender.baseGroup === 'later'
      const proj =
        sender.sender.kind === 'bot'
          ? { key: NO_PROJECT_GROUP_KEY, name: null }
          : resolveProject(
              sender.projectPath,
              sender.session?.scratch,
              sender.session?.projectOwner,
            )
      const isArchivedSession = isInboxItemSessionArchived(sender.session, sender.latest)
      const hostLabel = multiHost || sender.hostId !== null ? hostName(sender.hostId) : null
      const replyBucket = sentReplies[sender.key]
      const lastLocalReply =
        replyBucket && replyBucket.itemId === (sender.latest?.id ?? sender.key)
          ? replyBucket.entries[replyBucket.entries.length - 1]?.text
          : null
      const subtitle = lastLocalReply
        ? t('inbox.list.youPrefix', { text: lastLocalReply })
        : sender.sender.kind === 'routine'
          ? formatSubtitle([sender.name, t('inbox.meta.routine')], sender.name)
          : isArchivedSession
            ? formatSubtitle([sender.name, t('inbox.meta.archived')], sender.name)
            : formatSubtitle(
                [sender.name, proj.name ?? (sender.bot ? null : hostLabel)],
                sender.name,
              )

      return {
        key: `inbox:${sender.key}`,
        group,
        readerKind: 'inbox',
        senderKey: sender.key,
        projectKey: proj.key,
        projectName: proj.name,
        hostId: sender.hostId,
        agentId: sender.agentId,
        bot: sender.bot,
        botName: sender.bot?.name ?? null,
        task: sender.task,
        routine: sender.routine,
        session: sender.session,
        primaryRequest: null,
        allRequests: [],
        sender,
        workItem: overviewModel.byKey.get(cKey) ?? null,
        headline: sender.headline,
        sourceName: sender.name,
        subtitle,
        timestamp: sender.latestAt,
        isSnoozed,
        laterAt: sender.laterAt,
        isUnread: group === 'news' && sender.isUnread && !sender.isMuted,
        isMuted: sender.isMuted,
        isArchivedSession,
        visualKind: sender.visualKind,
      }
    }

    const allNews = partitioned.news.map((sender) => mapSenderItem(sender, 'news'))
    // Keep snoozed items clearly visible at the top of Seen (sorted by soonest wake time),
    // followed by normal Seen items (newest first).
    const allSeen = [
      ...partitioned.todo.map((sender) => mapSenderItem(sender, 'seen')),
      ...partitioned.later.map((sender) => mapSenderItem(sender, 'seen')),
      ...partitioned.seen.map((sender) => mapSenderItem(sender, 'seen')),
    ]

    const allItems = [...allWaiting, ...allNews, ...allSeen]
    const totalWaitingCount = allWaiting.length
    const totalUnreadNewsCount = allNews.filter((item) => item.isUnread).length
    const totalCount = allItems.length

    // Collect distinct project options across all unfiltered Inbox items.
    const projCounts = new Map<string, OverviewInboxProjectOption>()
    for (const item of allItems) {
      const existing = projCounts.get(item.projectKey)
      if (existing) {
        existing.count += 1
      } else {
        projCounts.set(item.projectKey, {
          key: item.projectKey,
          name: item.projectName,
          isNoProject: item.projectKey === NO_PROJECT_GROUP_KEY,
          count: 1,
        })
      }
    }
    const projectOptions = [...projCounts.values()].sort((a, b) => {
      if (a.isNoProject !== b.isNoProject) return a.isNoProject ? 1 : -1
      return b.count - a.count || (a.name ?? '').localeCompare(b.name ?? '')
    })

    // Apply active project filter (if valid; if filter project disappeared, show all).
    const activeFilter = projectFilter && projCounts.has(projectFilter) ? projectFilter : null
    const matchesProject = (item: OverviewInboxItem) =>
      activeFilter === null || item.projectKey === activeFilter

    const waiting = allWaiting.filter(matchesProject)
    const news = allNews.filter(matchesProject)
    const seen = allSeen.filter(matchesProject)
    const ordered = seenCollapsed ? [...waiting, ...news] : [...waiting, ...news, ...seen]

    const byKey = new Map<string, OverviewInboxItem>()
    const bySenderKey = new Map<string, OverviewInboxItem>()
    for (const item of [...waiting, ...news, ...seen]) {
      byKey.set(item.key, item)
      if (item.senderKey) bySenderKey.set(item.senderKey, item)
    }

    return {
      waiting,
      news,
      seen,
      ordered,
      byKey,
      bySenderKey,
      projects: projectOptions,
      totalWaitingCount,
      totalUnreadNewsCount,
      totalCount,
      isFiltered: projectFilter !== null,
      loaded,
    }
  }, [
    overviewModel.waitingItems,
    overviewModel.byKey,
    requests,
    projectFilter,
    senders,
    loaded,
    heldNewsSenderKey,
    seenCollapsed,
    sentReplies,
    sessionsById,
    tasksById,
    botsById,
    projects,
    otherHosts.length,
    hostName,
    t,
  ])
}
