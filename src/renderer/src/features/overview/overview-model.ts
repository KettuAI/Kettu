// Unified Overview projection built directly on existing Activity, Routine, and Inbox models.
// Groups cross-host work by project, tracks quiet projects & idle sessions, folds subsessions
// with waiting rollup, and builds the "While you were away" summary without per-row RPCs.

import { useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import type { AgentInboxItem } from '@shared/agent-inbox'
import { showsFailure, type SessionSummary } from '@shared/agent-host'
import type { BotView } from '@shared/bots'
import { getProjectOwnershipIndex } from '@shared/project-ownership'
import { formatCjkBoundaries } from '@shared/overview-flow'
import { FAILED_RUN_STATUSES, isActiveRun, type RoutineView } from '@shared/routines'
import type { AgentId } from '@shared/thread'
import { keptSteps } from '@shared/task-steps'
import { doneSteps, type TaskSummary } from '@shared/workflow'
import { useInboxSenders, type InboxSenderRow } from '@renderer/features/inbox/senders-model'
import {
  optimisticallyClearedSessions,
  useInboxRequestsStore,
} from '@renderer/features/inbox/use-requests'
import { useShownRoutines } from '@renderer/features/routines/window-routines'
import { doingOf } from '@renderer/features/session/doing-text'
import { projectNameHints } from '@renderer/features/session/project-names'
import {
  type ActivityItem,
  type ActivitySession,
  type ActivityTask,
} from '@renderer/features/sidebar/activity-sessions'
import { useActivitySessions } from '@renderer/features/sidebar/use-activity-sessions'
import { routineHost } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { useBotsStore } from '@renderer/stores/bots'
import { isAway, shownHosts, useOtherHosts } from '@renderer/stores/hosts'
import { isProjectArchived, useProjectsStore } from '@renderer/stores/projects'
import {
  hostOfSession,
  sessionTitle,
  useSessionsStore,
  type SessionNode,
} from '@renderer/stores/sessions'
import { useSettingsStore } from '@renderer/stores/settings'
import { useTasksStore } from '@renderer/stores/tasks'
import { useViewStore } from '@renderer/stores/view'
import type { OverviewFilterKind } from './overview-store'

import {
  buildTaskStepSessionMap,
  canonicalWaitingKeyForRequest,
  canonicalWaitingKeyForSender,
  collectOverviewWaitingKeys,
  collectOverviewWaitingTargets,
  collectSubsessions,
  indexSendersAndFailures,
  isCancelledOrArchivedTaskSender,
  rootSessionIdOf,
  useOverviewNavBadge,
  useOverviewWaitingTargets,
  type OverviewSubsession,
  type OverviewWaitingEntry,
  type OverviewWaitingTarget,
  type OverviewWorkKind,
  type OverviewWorkState,
} from './overview-nav-badge'

export {
  buildTaskStepSessionMap,
  canonicalWaitingKeyForRequest,
  canonicalWaitingKeyForSender,
  collectOverviewWaitingKeys,
  collectOverviewWaitingTargets,
  rootSessionIdOf,
  useOverviewNavBadge,
  useOverviewWaitingTargets,
  type OverviewSubsession,
  type OverviewWaitingEntry,
  type OverviewWaitingTarget,
  type OverviewWorkKind,
  type OverviewWorkState,
}

export const NO_PROJECT_GROUP_KEY = '__no_project__'

const STATE_RANK: Record<OverviewWorkState, number> = {
  wait: 0,
  cut: 1,
  run: 2,
  done: 3,
  idle: 4,
}

export interface OverviewWorkItem {
  key: string
  id: string
  kind: OverviewWorkKind
  state: OverviewWorkState
  /** True for a permanently stopped (cancelled) workflow: shows "Stopped", never "Continue". */
  ended: boolean
  unread: boolean
  title: string
  projectKey: string
  projectName: string | null
  projectPath: string | null
  hostId: string | null
  updatedAt: number
  startedAt: number | null
  agentId: AgentId | null
  bot: BotView | null
  botName: string | null
  /** Plan step progress (sessions) or completed/total steps (workflows). */
  stepProgress: { done: number; total: number } | null
  /** Non-archived child subsessions attached to a top-level session row. */
  subsessions: OverviewSubsession[]
  /** Whether this item can be stopped right now (running/waiting session or running workflow). */
  canStop: boolean
  /** Whether this item can be archived right now (ended workflow or non-running session). */
  canArchive: boolean
  /** Whether this interrupted/errored non-workflow session offers a direct "Continue" button. */
  canContinue: boolean
  /** Backing source records (only one family populated). */
  activityTask?: ActivityTask
  activitySession?: ActivitySession
  idleNode?: SessionNode
  routine?: RoutineView
  failedInboxItem?: AgentInboxItem | null
  /** Related Inbox sender row when this item also has an open Inbox thread. */
  inboxSender?: InboxSenderRow | null
}

export interface OverviewProjectGroup {
  key: string
  name: string | null
  isNoProject: boolean
  items: OverviewWorkItem[]
  waitingCount: number
  runningCount: number
  latestAt: number
}

export interface OverviewAwaySummaryItem {
  id: string
  title: string
  detail: string
  unread: boolean
  senderKey: string
  itemKey: string | null
  createdAt: number
}

export interface OverviewAwayCardModel {
  since: number
  waitingCount: number
  waitingPreview: string
  summaries: OverviewAwaySummaryItem[]
  batchIds: string[]
}

export interface OverviewModel {
  /** All active (non-idle) work items across visible hosts. */
  activeItems: OverviewWorkItem[]
  /** Active items matching the current kind filter. */
  filteredItems: OverviewWorkItem[]
  /** Project-grouped active items for the current kind filter. */
  groups: OverviewProjectGroup[]
  /** Quiet (idle) top-level sessions shown folded under the Sessions filter; empty under others. */
  idleSessions: OverviewWorkItem[]
  /** How many there are, whichever filter is on. */
  idleCount: number
  /** Number of visible unarchived projects with no active work items. */
  quietProjectsCount: number
  /** Counts per filter tab (over active non-idle items). */
  counts: Record<OverviewFilterKind, number>
  /** True when more than one host is visible so computer names appear on wide rows. */
  showHost: boolean
  /** Lookup of every active + idle item by `key`. */
  byKey: Pick<ReadonlyMap<string, OverviewWorkItem>, 'get' | 'has'>
  /** Total active items waiting for user input/decision. */
  waitingItems: OverviewWorkItem[]
}

function pathLeaf(path: string | null | undefined): string | null {
  if (!path) return null
  const clean = hostPath(path).replace(/[\\/]+$/, '')
  if (!clean) return null
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  return slash >= 0 ? clean.slice(slash + 1) || null : clean
}

function mapTaskToWorkItem(
  item: ActivityTask,
  projectKey: string,
  projectName: string | null,
  inboxSender: InboxSenderRow | null,
): OverviewWorkItem {
  const { task } = item
  const cancelled = task.status === 'cancelled'
  const hasInboxWait = Boolean(inboxSender?.hasHandOff && !inboxSender.isMuted)
  let state: OverviewWorkState
  if (cancelled) {
    state = 'cut'
  } else if (item.bucket === 'waiting' || hasInboxWait) {
    state = 'wait'
  } else if (item.bucket === 'interrupted') {
    state = 'cut'
  } else if (item.bucket === 'running' || item.bucket === 'background') {
    state = 'run'
  } else {
    state = 'done'
  }

  const steps = keptSteps(task)
  const live = task.status === 'running'

  return {
    key: `task:${task.id}`,
    id: task.id,
    kind: 'flow',
    state,
    ended: cancelled,
    unread: task.unread && state === 'done',
    title: task.title,
    projectKey,
    projectName,
    projectPath: task.projectPath,
    hostId: item.hostId,
    updatedAt: item.updatedAt,
    startedAt: task.createdAt,
    agentId: task.agents[0] ?? null,
    bot: null,
    botName: null,
    stepProgress: steps.length > 0 ? { done: doneSteps(steps), total: steps.length } : null,
    subsessions: [],
    canStop: live,
    canArchive: !live && task.archivedAt === null,
    canContinue: false,
    activityTask: item,
    inboxSender,
  }
}

function mapSessionToWorkItem(
  item: ActivitySession,
  projectKey: string,
  projectName: string | null,
  bot: BotView | null,
  inboxSender: InboxSenderRow | null,
  clearedSessionIds?: ReadonlySet<string>,
): OverviewWorkItem {
  const { node } = item
  const { summary } = node
  const subsessions = collectSubsessions(node).map((sub) =>
    sub.state === 'wait' && clearedSessionIds?.has(sub.id)
      ? { ...sub, state: 'run' as const }
      : sub,
  )
  const subWaiting = subsessions.some((sub) => sub.state === 'wait')
  const hasInboxWait = Boolean(inboxSender?.hasHandOff && !inboxSender.isMuted)
  const ownWaiting = item.bucket === 'waiting' && !clearedSessionIds?.has(summary.id)

  let state: OverviewWorkState
  if (ownWaiting || subWaiting || hasInboxWait) {
    state = 'wait'
  } else if (item.bucket === 'interrupted' || showsFailure(summary)) {
    state = 'cut'
  } else if (
    item.bucket === 'running' ||
    item.bucket === 'background' ||
    item.bucket === 'waiting'
  ) {
    state = 'run'
  } else {
    state = 'done'
  }

  const isBot = item.botRole !== null
  const plan = summary.plan
  const stepProgress = plan && plan.total > 0 ? { done: plan.done, total: plan.total } : null
  const isLive = state === 'run' || state === 'wait'
  const isReadOnlyBotWork = summary.origin === 'bot_work'

  return {
    key: sessionItemKey(summary.id),
    id: summary.id,
    kind: isBot ? 'bot' : 'chat',
    state,
    ended: false,
    unread:
      state === 'done' &&
      (summary.attention === 'unread' ||
        Boolean(inboxSender?.isUnread) ||
        subsessions.some((sub) => sub.summary.attention === 'unread')),
    title: sessionTitle(summary),
    projectKey,
    projectName,
    projectPath: summary.scratch ? null : summary.projectPath,
    hostId: item.hostId,
    updatedAt: item.updatedAt,
    startedAt: summary.turnStartedAt ?? summary.createdAt,
    agentId: summary.agentId,
    bot,
    botName: item.botName ?? bot?.name ?? null,
    stepProgress,
    subsessions,
    canStop:
      isLive &&
      !isReadOnlyBotWork &&
      (item.status.running || item.status.starting || state === 'wait'),
    canArchive: !isLive && summary.origin !== 'bot_main',
    canContinue: state === 'cut' && summary.interrupted != null && !isReadOnlyBotWork,
    activitySession: item,
    inboxSender,
  }
}

function sessionItemKey(sessionId: string): string {
  return `session:${sessionId}`
}

function mapIdleSessionToWorkItem(
  node: SessionNode,
  hostId: string | null,
  projectKey: string,
  projectName: string | null,
): OverviewWorkItem {
  const { summary } = node
  const subsessions = collectSubsessions(node)
  const plan = summary.plan
  return {
    key: sessionItemKey(summary.id),
    id: summary.id,
    kind: 'chat',
    state: 'idle',
    ended: false,
    unread: false,
    title: sessionTitle(summary),
    projectKey,
    projectName,
    projectPath: summary.scratch ? null : summary.projectPath,
    hostId,
    updatedAt: summary.updatedAt,
    startedAt: summary.createdAt,
    agentId: summary.agentId,
    bot: null,
    botName: null,
    stepProgress: plan && plan.total > 0 ? { done: plan.done, total: plan.total } : null,
    subsessions,
    canStop: false,
    canArchive: true,
    canContinue: false,
    idleNode: node,
  }
}

function mapRoutineToWorkItem(
  routine: RoutineView,
  hostId: string | null,
  projectKey: string,
  projectName: string | null,
  bot: BotView | null,
  failedInboxItem: AgentInboxItem | null,
  inboxSender: InboxSenderRow | null,
): OverviewWorkItem | null {
  const active = routine.activeRun
  const last = routine.lastRun
  const hasOpenFail = failedInboxItem !== null && failedInboxItem.status === 'open'
  const lastFailed = last !== null && FAILED_RUN_STATUSES.includes(last.status)
  const hasUnseenFailure = routine.unseen.failed > 0 || (lastFailed && !last.seen) || hasOpenFail
  const hasUnseenEnded = routine.unseen.ended > 0

  const hasInboxWait = Boolean(inboxSender?.hasHandOff && !inboxSender.isMuted)

  let state: OverviewWorkState | null = null
  if (active?.status === 'waiting' || hasOpenFail || hasInboxWait) {
    state = 'wait'
  } else if (hasUnseenFailure) {
    state = 'cut'
  } else if (active && isActiveRun(active.status)) {
    state = 'run'
  } else if (last?.status === 'interrupted' && !last.seen) {
    state = 'cut'
  } else if (hasUnseenEnded || (inboxSender && inboxSender.isUnread)) {
    state = 'done'
  }
  if (state === null) return null

  const updatedAt = Math.max(
    active?.startedAt ?? 0,
    last?.endedAt ?? last?.startedAt ?? 0,
    failedInboxItem?.updatedAt ?? 0,
    routine.updatedAt,
  )

  return {
    key: `routine:${routine.id}`,
    id: routine.id,
    kind: 'time',
    state,
    ended: false,
    unread: state === 'done' && (hasUnseenEnded || Boolean(inboxSender?.isUnread)),
    title: routine.name,
    projectKey,
    projectName,
    projectPath: routine.projectPath,
    hostId,
    updatedAt,
    startedAt: active?.startedAt ?? last?.startedAt ?? null,
    agentId: routine.agentId,
    bot,
    botName: bot?.name ?? null,
    stepProgress: null,
    subsessions: [],
    canStop: false,
    canArchive: false,
    canContinue: false,
    routine,
    failedInboxItem,
    inboxSender,
  }
}

export function useOverviewModel(
  filter: OverviewFilterKind,
  keptDoneKeys?: ReadonlySet<string>,
): OverviewModel {
  const { items: activityList, showHost } = useActivitySessions()
  const routines = useShownRoutines()
  const { senders: inboxSenders } = useInboxSenders()
  const inboxById = useAgentInboxStore((s) => s.byId)
  const sessionsById = useSessionsStore((s) => s.byId)
  const projects = useProjectsStore((s) => s.projects)
  const botsById = useBotsStore((s) => s.byId)
  const tasksById = useTasksStore((s) => s.summaries)
  const answeredOptimistic = useInboxRequestsStore((s) => s.answeredOptimistic)
  const requestBuckets = useInboxRequestsStore((s) => s.bySession)
  const others = useOtherHosts()
  const hostFilter = useViewStore((s) => s.hostFilter)
  const hostOrder = useViewStore((s) => s.hostOrder)
  const hostWorkspaces = useSettingsStore((s) => s.settings.hostWorkspaces)

  const hosts = useMemo(
    () => (others.length > 0 ? shownHosts(others, hostFilter, hostOrder, hostWorkspaces) : null),
    [others, hostFilter, hostOrder, hostWorkspaces],
  )
  const awayHosts = useMemo(
    () => new Set(others.filter((h) => isAway(h.connection)).map((h) => h.id)),
    [others],
  )
  const clearedSessionIds = useMemo(
    () => optimisticallyClearedSessions(answeredOptimistic, sessionsById, requestBuckets),
    [answeredOptimistic, sessionsById, requestBuckets],
  )

  return useMemo(() => {
    const ownership = getProjectOwnershipIndex(projects)
    const visibleProjects = projects.filter((p) => {
      if (isProjectArchived(p)) return false
      const h = hostOfPath(p.path)
      if (hosts ? !hosts.includes(h) : h !== null) return false
      if (h !== null && awayHosts.has(h)) return false
      return true
    })
    const hints = projectNameHints(visibleProjects)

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

    // Track all step session IDs owned by active tasks so idle sessions exclude them and
    // step-session inbox items resolve to the owning workflow task.
    const taskIdByStepSession = buildTaskStepSessionMap(tasksById)
    const allTaskIdByStepSession = buildTaskStepSessionMap(tasksById, { includeArchived: true })
    const claimedStepSessionIds = new Set<string>(taskIdByStepSession.keys())

    const { senderBySession, senderByTask, senderByRoutine, senderByBot, failedInboxByRoutine } =
      indexSendersAndFailures(inboxSenders, inboxById, sessionsById, taskIdByStepSession)

    const activeItems: OverviewWorkItem[] = []
    const activeSessionIds = new Set<string>()

    const pushActivityItem = (entry: ActivityItem) => {
      if (entry.kind === 'task') {
        const proj = resolveProject(entry.task.projectPath, false)
        const sender = senderByTask.get(entry.task.id) ?? null
        activeItems.push(mapTaskToWorkItem(entry, proj.key, proj.name, sender))
        for (const s of entry.stepSessions) claimedStepSessionIds.add(s.id)
        return
      }
      const { summary } = entry.node
      activeSessionIds.add(summary.id)
      const isBotMain = summary.origin === 'bot_main'
      const proj = isBotMain
        ? { key: NO_PROJECT_GROUP_KEY, name: null }
        : resolveProject(summary.projectPath, summary.scratch, summary.projectOwner)
      const bot = entry.botId ? (botsById[entry.botId] ?? null) : null
      const sender =
        senderBySession.get(summary.id) ??
        (isBotMain && bot ? (senderByBot.get(bot.id) ?? null) : null)
      activeItems.push(
        mapSessionToWorkItem(entry, proj.key, proj.name, bot, sender, clearedSessionIds),
      )
    }

    for (const entry of activityList) pushActivityItem(entry)

    // Add active/failed/unseen routines.
    for (const routine of routines) {
      const hostId = routineHost(routine.id)
      if (hostId !== null && awayHosts.has(hostId)) continue
      const owner = routine.projectPath ? ownership.ownerForPath(routine.projectPath) : undefined
      if (owner && isProjectArchived(owner)) continue
      const proj = resolveProject(routine.projectPath, !routine.projectPath)
      const bot = routine.botId ? (botsById[routine.botId] ?? null) : null
      const failedInbox = failedInboxByRoutine.get(routine.id) ?? null
      const sender = senderByRoutine.get(routine.id) ?? null
      const mapped = mapRoutineToWorkItem(
        routine,
        hostId,
        proj.key,
        proj.name,
        bot,
        failedInbox,
        sender,
      )
      if (mapped) activeItems.push(mapped)
    }

    // Collect idle ordinary sessions (shown folded in the Sessions filter) and keep any
    // recently-viewed completed sessions visible in place for the rest of this Overview visit.
    const childrenByParent = new Map<string, SessionSummary[]>()
    for (const s of Object.values(sessionsById)) {
      if (s.archivedAt != null || s.prepared || !s.parentId) continue
      let list = childrenByParent.get(s.parentId)
      if (!list) {
        list = []
        childrenByParent.set(s.parentId, list)
      }
      list.push(s)
    }
    const buildLeafNode = (summary: SessionSummary): SessionNode => ({
      summary,
      children: [],
      subagents: [],
      permissionCount: summary.permissionCount,
      running: summary.status === 'running' || summary.status === 'starting',
      own: {
        permissionCount: summary.permissionCount,
        running: summary.status === 'running' || summary.status === 'starting',
      },
      latestAt: summary.updatedAt,
    })
    const buildSimpleNode = (summary: SessionSummary): SessionNode => {
      const children = (childrenByParent.get(summary.id) ?? []).map(buildLeafNode)
      return {
        ...buildLeafNode(summary),
        children,
        latestAt: Math.max(summary.updatedAt, ...children.map((c) => c.latestAt)),
      }
    }

    const toIdleItem = (summary: SessionSummary): OverviewWorkItem => {
      const proj =
        summary.origin === 'bot_main'
          ? { key: NO_PROJECT_GROUP_KEY, name: null }
          : resolveProject(summary.projectPath, summary.scratch, summary.projectOwner)
      const node = buildSimpleNode(summary)
      return mapIdleSessionToWorkItem(node, hostOfSession(summary), proj.key, proj.name)
    }

    // By key. There can be thousands and only the Sessions filter lists them, so each one's item is
    // made for that list, or when its key is asked for.
    const idle = new Map<string, SessionSummary>()
    for (const summary of Object.values(sessionsById)) {
      if (summary.archivedAt != null || summary.prepared || summary.empty) continue
      if (summary.parentId) continue
      if (summary.origin === 'subagent' || summary.origin === 'routine') continue
      if (activeSessionIds.has(summary.id) || claimedStepSessionIds.has(summary.id)) continue
      const hostId = hostOfSession(summary)
      if (hosts ? !hosts.includes(hostId) : hostId !== null) continue
      if (hostId !== null && awayHosts.has(hostId)) continue
      if (!summary.scratch) {
        const owner = ownership.ownerForSession(summary)
        if (owner && isProjectArchived(owner)) continue
      }
      const sender = senderBySession.get(summary.id) ?? null
      const hasInboxWait = Boolean(sender?.hasHandOff && !sender.isMuted)
      const isBotOrigin = summary.origin === 'bot_main' || summary.origin === 'bot_work'
      if (isBotOrigin && !hasInboxWait) continue
      const key = sessionItemKey(summary.id)
      if (hasInboxWait) {
        const bot = summary.bot?.botId ? (botsById[summary.bot.botId] ?? null) : null
        activeItems.push({
          ...toIdleItem(summary),
          kind: isBotOrigin ? 'bot' : 'chat',
          state: 'wait',
          bot,
          botName: bot?.name ?? summary.bot?.botName ?? null,
          canArchive: false,
          inboxSender: sender,
        })
      } else if (keptDoneKeys?.has(key)) {
        activeItems.push({
          ...toIdleItem(summary),
          state: 'done',
          unread: false,
          inboxSender: sender,
        })
      } else {
        idle.set(key, summary)
      }
    }

    // Include any remaining unmuted open Inbox todo senders so Overview waiting rows,
    // Away card counts, sidebar badge, and Inbox Waiting group stay strictly identical.
    const seenActiveKeys = new Set(activeItems.map((item) => item.key))
    for (const sender of inboxSenders) {
      if (!sender.hasHandOff || sender.isMuted) continue
      if (hosts ? !hosts.includes(sender.hostId) : sender.hostId !== null) continue
      if (sender.hostId !== null && awayHosts.has(sender.hostId)) continue
      if (sender.projectPath) {
        const owner = ownership.ownerForPath(sender.projectPath)
        if (owner && isProjectArchived(owner)) continue
      }
      if (
        isCancelledOrArchivedTaskSender(sender, tasksById, sessionsById, allTaskIdByStepSession)
      ) {
        continue
      }
      const key = canonicalWaitingKeyForSender(sender, sessionsById, taskIdByStepSession)
      if (seenActiveKeys.has(key)) continue
      seenActiveKeys.add(key)
      const proj =
        sender.sender.kind === 'bot'
          ? { key: NO_PROJECT_GROUP_KEY, name: null }
          : resolveProject(sender.projectPath, !sender.projectPath)
      const kind: OverviewWorkKind =
        sender.sender.kind === 'routine'
          ? 'time'
          : sender.sender.kind === 'bot'
            ? 'bot'
            : sender.sender.kind === 'task'
              ? 'flow'
              : 'chat'
      activeItems.push({
        key,
        id: sender.sender.id,
        kind,
        state: 'wait',
        ended: false,
        unread: sender.isUnread,
        title: sender.name,
        projectKey: proj.key,
        projectName: proj.name,
        projectPath: sender.projectPath,
        hostId: sender.hostId,
        updatedAt: sender.latestAt,
        startedAt: sender.latest?.createdAt ?? sender.latestAt,
        agentId: sender.agentId,
        bot: sender.bot,
        botName: sender.bot?.name ?? null,
        stepProgress: null,
        subsessions: [],
        canStop: false,
        canArchive: false,
        canContinue: false,
        routine: sender.routine ?? undefined,
        inboxSender: sender,
      })
    }

    // Counts per kind tab (strictly over active non-idle work items).
    const counts: Record<OverviewFilterKind, number> = {
      all: activeItems.length,
      flow: 0,
      chat: 0,
      bot: 0,
      time: 0,
    }
    for (const item of activeItems) counts[item.kind] += 1

    const filteredItems =
      filter === 'all' ? activeItems : activeItems.filter((item) => item.kind === filter)

    // Group filtered active items by project.
    const groupMap = new Map<string, OverviewProjectGroup>()
    for (const item of filteredItems) {
      let group = groupMap.get(item.projectKey)
      if (!group) {
        group = {
          key: item.projectKey,
          name: item.projectName,
          isNoProject: item.projectKey === NO_PROJECT_GROUP_KEY,
          items: [],
          waitingCount: 0,
          runningCount: 0,
          latestAt: 0,
        }
        groupMap.set(item.projectKey, group)
      }
      group.items.push(item)
      if (item.state === 'wait') group.waitingCount += 1
      if (item.state === 'run') group.runningCount += 1
      if (item.updatedAt > group.latestAt) group.latestAt = item.updatedAt
    }

    for (const group of groupMap.values()) {
      group.items.sort(
        (a, b) =>
          STATE_RANK[a.state] - STATE_RANK[b.state] ||
          b.updatedAt - a.updatedAt ||
          a.key.localeCompare(b.key),
      )
    }

    const groups = [...groupMap.values()].sort((a, b) => {
      // Keep "No project" at the bottom.
      if (a.isNoProject !== b.isNoProject) return a.isNoProject ? 1 : -1
      // Projects with waiting items come first.
      if (a.waitingCount > 0 !== b.waitingCount > 0) return a.waitingCount > 0 ? -1 : 1
      const aRank = STATE_RANK[a.items[0]!.state]
      const bRank = STATE_RANK[b.items[0]!.state]
      if (aRank !== bRank) return aRank - bRank
      return b.latestAt - a.latestAt || a.key.localeCompare(b.key)
    })

    const activeProjectKeys = new Set(activeItems.map((i) => i.projectKey))
    const quietProjectsCount = visibleProjects.filter((p) => !activeProjectKeys.has(p.path)).length

    const idleSessions =
      filter === 'chat'
        ? [...idle.values()]
            .map(toIdleItem)
            .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
        : []

    const made = new Map<string, OverviewWorkItem>()
    for (const item of activeItems) if (!idle.has(item.key)) made.set(item.key, item)
    for (const item of idleSessions) made.set(item.key, item)
    const byKey: OverviewModel['byKey'] = {
      has: (key) => made.has(key) || idle.has(key),
      get: (key) => {
        const summary = idle.get(key)
        if (summary && !made.has(key)) made.set(key, toIdleItem(summary))
        return made.get(key)
      },
    }

    const waitingItems = activeItems
      .filter((item) => item.state === 'wait')
      .sort((a, b) => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key))

    return {
      activeItems,
      filteredItems,
      groups,
      idleSessions,
      idleCount: idle.size,
      quietProjectsCount,
      counts,
      showHost,
      byKey,
      waitingItems,
    }
  }, [
    activityList,
    routines,
    inboxSenders,
    inboxById,
    sessionsById,
    projects,
    botsById,
    tasksById,
    hosts,
    awayHosts,
    clearedSessionIds,
    filter,
    keptDoneKeys,
    showHost,
  ])
}

/** Builds the "While you were away" card model when returning after an absence, or null when nothing new. */
export function useOverviewAwayCard(
  model: OverviewModel,
  awaySince: number | null,
  dismissedWatermark: number,
  dismissedAwayIds: readonly string[],
): OverviewAwayCardModel | null {
  const { t } = useTranslation('overview')
  const { senders } = useInboxSenders()

  return useMemo(() => {
    if (awaySince === null) return null
    const dismissed = new Set(dismissedAwayIds)
    const since = Math.max(awaySince, dismissedWatermark)

    const waiting = model.waitingItems.filter((item) => !dismissed.has(`wait:${item.key}`))

    // Summaries received while away (non-todo reports/completions in agentInbox).
    const summaries: OverviewAwaySummaryItem[] = []
    for (const sender of senders) {
      if (sender.isMuted || sender.hasHandOff) continue
      const latest = sender.latest
      if (!latest || latest.createdAt < since) continue
      if (dismissed.has(`sum:${latest.id}`)) continue
      const itemKey = sender.task
        ? `task:${sender.task.id}`
        : sender.routine
          ? `routine:${sender.routine.id}`
          : sender.sessionId
            ? `session:${sender.sessionId}`
            : null
      summaries.push({
        id: `sum:${latest.id}`,
        title: latest.title || sender.headline,
        detail: latest.context?.trim() || sender.name,
        unread: sender.isUnread,
        senderKey: sender.key,
        itemKey,
        createdAt: latest.createdAt,
      })
    }
    summaries.sort((a, b) => b.createdAt - a.createdAt)

    const waitingCount = waiting.length
    if (waitingCount === 0 && summaries.length === 0) return null

    const waitingPreview = waiting
      .slice(0, 3)
      .map((item) => item.title)
      .join(t('overview.away.sep'))

    const batchIds = [...waiting.map((item) => `wait:${item.key}`), ...summaries.map((s) => s.id)]

    return {
      since: awaySince,
      waitingCount,
      waitingPreview,
      summaries: summaries.slice(0, 4),
      batchIds,
    }
  }, [awaySince, dismissedWatermark, dismissedAwayIds, model.waitingItems, senders, t])
}

/** Builds a concise single-line "what it is doing right now" summary for an Overview row. */
export function overviewRowStatusLine(
  item: OverviewWorkItem,
  t: ReturnType<typeof useTranslation<'overview'>>['t'],
  formatStepName?: (step: TaskSummary['steps'][number]) => string,
): string {
  if (item.kind === 'flow' && item.activityTask) {
    const { task } = item.activityTask
    if (task.status === 'cancelled') {
      return t('overview.status.workflowStopped')
    }
    if (task.status === 'done') {
      return t('overview.status.workflowDone', { count: doneSteps(task.steps) })
    }
    if (task.status === 'dropped') {
      return t('overview.status.workflowDropped')
    }
    const labelOf = (step: TaskSummary['steps'][number]) =>
      formatStepName ? formatStepName(step) : step.displayName || step.name
    const waitingSteps = task.steps.filter((s) => s.state === 'needs_you' || s.state === 'error')
    const runningSteps = task.steps.filter((s) => s.state === 'running')
    if (waitingSteps.length > 0) {
      const first = waitingSteps[0]!
      const step = labelOf(first)
      const runningCount = runningSteps.length
      if (first.question) {
        return runningCount > 0
          ? formatCjkBoundaries((slot) =>
              t('overview.status.questionWithRunning', {
                question: slot(first.question!),
                count: runningCount,
              }),
            )
          : first.question
      }
      if (first.state === 'error') {
        return formatCjkBoundaries((slot) =>
          runningCount > 0
            ? t('overview.status.stepErrorWithRunning', { step: slot(step), count: runningCount })
            : t('overview.status.stepError', { step: slot(step) }),
        )
      }
      if (first.mode === 'review') {
        return formatCjkBoundaries((slot) =>
          runningCount > 0
            ? t('overview.status.stepReviewWithRunning', { step: slot(step), count: runningCount })
            : t('overview.status.stepReview', { step: slot(step) }),
        )
      }
      return formatCjkBoundaries((slot) =>
        runningCount > 0
          ? t('overview.status.stepWaitingWithRunning', { step: slot(step), count: runningCount })
          : t('overview.status.stepWaiting', { step: slot(step) }),
      )
    }
    if (runningSteps.length > 0) {
      return formatCjkBoundaries((slot) =>
        t('overview.status.stepsRunning', {
          steps: runningSteps.map((s) => slot(labelOf(s))).join(t('overview.away.sep')),
        }),
      )
    }
    return t('overview.status.running')
  }

  if (item.kind === 'time' && item.routine) {
    const { routine, failedInboxItem } = item
    if (routine.activeRun?.status === 'waiting') {
      return t('overview.status.waitingApproval')
    }
    if (routine.activeRun && isActiveRun(routine.activeRun.status)) {
      return t('overview.status.running')
    }
    if (failedInboxItem) {
      return failedInboxItem.times && failedInboxItem.times > 1
        ? t('overview.status.failedTimes', { count: failedInboxItem.times })
        : failedInboxItem.title
    }
    if (routine.lastRun?.error?.message) return routine.lastRun.error.message
    if (routine.lastRun?.output) return routine.lastRun.output.split('\n')[0]?.trim() || ''
    return t('overview.status.done')
  }

  const summary = item.activitySession?.node.summary ?? item.idleNode?.summary
  if (!summary) return ''

  if (item.state === 'wait') {
    const waitingSub = item.subsessions.find((sub) => sub.state === 'wait')
    if (waitingSub && summary.permissionCount === 0 && !summary.folderAsk) {
      return t('overview.status.subsessionWaiting', { title: waitingSub.title })
    }
    if (summary.folderAsk) return t('overview.status.waitingFolder')
    if (summary.permissionCount > 0 || summary.status === 'awaiting_permission') {
      if (summary.activity) {
        const target = summary.activity.detail || summary.activity.title
        if (target) {
          return formatCjkBoundaries((slot) =>
            summary.activity!.toolKind === 'execute'
              ? t('overview.status.waitingRun', { target: slot(target) })
              : t('overview.status.waitingApprove', { target: slot(target) }),
          )
        }
      }
      return t('overview.status.waitingApproval')
    }
    if (item.inboxSender?.hasHandOff && !item.inboxSender.isMuted) {
      return item.inboxSender.headline
    }
    if (summary.activity) {
      const target = summary.activity.detail || summary.activity.title
      if (target) {
        return formatCjkBoundaries((slot) =>
          t('overview.status.waitingApprove', { target: slot(target) }),
        )
      }
    }
    return t('overview.status.waitingDecision')
  }

  if (item.state === 'cut') {
    if (summary.interrupted) return t('overview.status.interrupted')
    if (summary.error) return summary.error
    return t('overview.status.failed')
  }

  if (item.state === 'run') {
    return doingOf(summary).text
  }

  if (item.state === 'done') {
    if (summary.lastTurn?.summary) return summary.lastTurn.summary
    if (summary.plan?.lastCompleted?.text) return summary.plan.lastCompleted.text
    return t('overview.status.done')
  }

  // Idle session
  if (summary.lastTurn?.summary) return summary.lastTurn.summary
  return t('overview.status.idle')
}
