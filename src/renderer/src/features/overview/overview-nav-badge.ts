// Lightweight sidebar badge & canonical waiting-target deduplication for Overview.
// Split from `overview-model.ts` so the sidebar nav badge does not pull the full Overview page
// projection (`useOverviewModel`, `useOverviewAwayCard`, row formatters) into cold-boot startup.

import { useSyncExternalStore } from 'react'
import type { AgentInboxItem } from '@shared/agent-inbox'
import { showsFailure, type SessionSummary } from '@shared/agent-host'
import { getProjectOwnershipIndex } from '@shared/project-ownership'
import type { RoutineView } from '@shared/routines'
import { sessionKey } from '@shared/session-keys'
import type { AgentId } from '@shared/thread'
import type { TaskSummary } from '@shared/workflow'
import { useInboxUiStore } from '@renderer/features/inbox/inbox-store'
import type { InboxRequestItem } from '@renderer/features/inbox/requests-model'
import {
  inboxDeferTick,
  inboxSendersNow,
  subscribeInboxDefer,
  useInboxBadge,
  type InboxSenderRow,
} from '@renderer/features/inbox/senders-model'
import {
  optimisticallyClearedSessions,
  useInboxRequestsStore,
} from '@renderer/features/inbox/use-requests'
import { shownRoutines } from '@renderer/features/routines/window-routines'
import type { ActivityItem } from '@renderer/features/sidebar/activity-sessions'
import {
  activityInputs,
  activityListOf,
  subscribeActivityInputs,
  useUnreadCompleted,
  type ActivityInputs,
} from '@renderer/features/sidebar/use-activity-sessions'
import { routineHost, routineKey } from '@renderer/lib/host'
import { i18n } from '@renderer/lib/i18n'
import { useAgentInboxStore } from '@renderer/stores/agent-inbox'
import { useLaunchLists } from '@renderer/stores/launch-lists'
import { isProjectArchived, type useProjectsStore } from '@renderer/stores/projects'
import { useRemindersStore } from '@renderer/stores/reminders'
import { useRoutinesStore } from '@renderer/stores/routines'
import {
  hostOfSession,
  sessionTitle,
  useSessionsStore,
  type SessionNode,
} from '@renderer/stores/sessions'
import type { OverviewFilterKind } from './overview-store'

export type OverviewWorkKind = Exclude<OverviewFilterKind, 'all'>
export type OverviewWorkState = 'wait' | 'cut' | 'run' | 'done' | 'idle'

export interface OverviewSubsession {
  id: string
  title: string
  agentId: AgentId
  hostId: string | null
  state: Exclude<OverviewWorkState, 'idle'>
  updatedAt: number
  summary: SessionSummary
}

function classifySubsessionState(summary: SessionSummary): Exclude<OverviewWorkState, 'idle'> {
  if (
    summary.status === 'awaiting_permission' ||
    summary.attention === 'permission' ||
    summary.permissionCount > 0 ||
    summary.folderAsk
  ) {
    return 'wait'
  }
  if (summary.interrupted != null || showsFailure(summary)) return 'cut'
  if (summary.status === 'running' || summary.status === 'starting') return 'run'
  return 'done'
}

export function collectSubsessions(node: SessionNode): OverviewSubsession[] {
  const out: OverviewSubsession[] = []
  for (const child of node.children) {
    if (child.summary.archivedAt != null) continue
    out.push({
      id: child.summary.id,
      title: sessionTitle(child.summary),
      agentId: child.summary.agentId,
      hostId: hostOfSession(child.summary),
      state: classifySubsessionState(child.summary),
      updatedAt: child.summary.updatedAt,
      summary: child.summary,
    })
  }
  return out
}

export function rootSessionIdOf(
  sessionId: string,
  sessionsById: Readonly<Record<string, SessionSummary>>,
): string {
  let cur = sessionId
  const seen = new Set<string>()
  while (cur && !seen.has(cur)) {
    seen.add(cur)
    const parentId = sessionsById[cur]?.parentId
    if (!parentId || !sessionsById[parentId]) break
    cur = parentId
  }
  return cur
}

export function buildTaskStepSessionMap(
  tasksById: Readonly<Record<string, TaskSummary>>,
  options?: { includeArchived?: boolean },
): Map<string, string> {
  const includeArchived = options?.includeArchived === true
  const map = new Map<string, string>()
  const add = (sessionId: string, hostId: string | null | undefined, taskId: string) => {
    map.set(sessionId, taskId)
    if (hostId) map.set(sessionKey(hostId, sessionId), taskId)
  }
  for (const task of Object.values(tasksById)) {
    if (!includeArchived && task.archivedAt !== null) continue
    for (const step of task.steps) {
      if (step.sessionId) add(step.sessionId, step.hostId, task.id)
      for (const ref of step.roundSessions ?? []) {
        add(ref.sessionId, ref.hostId, task.id)
      }
    }
  }
  return map
}

export function isCancelledOrArchivedTaskSender(
  sender: InboxSenderRow,
  tasksById: Readonly<Record<string, TaskSummary>>,
  sessionsById: Readonly<Record<string, SessionSummary>>,
  allTaskIdByStepSession: ReadonlyMap<string, string>,
): boolean {
  if (sender.sender.kind === 'task') {
    const task = sender.task ?? tasksById[sender.sender.id]
    return task?.status === 'cancelled' || task?.archivedAt != null
  }
  if (!sender.sessionId) return false
  const stepTaskId =
    allTaskIdByStepSession.get(sender.sessionId) ?? sessionsById[sender.sessionId]?.task?.taskId
  if (!stepTaskId) return false
  const task = tasksById[stepTaskId]
  return task?.status === 'cancelled' || task?.archivedAt != null
}

/**
 * Resolves the canonical Overview/Inbox deduplication key for an `InboxSenderRow`
 * (`task:<id>`, `routine:<id>`, `session:<rootId>`, or `inbox:<senderKey>`).
 */
export function canonicalWaitingKeyForSender(
  sender: InboxSenderRow,
  sessionsById: Readonly<Record<string, SessionSummary>>,
  taskIdByStepSession: ReadonlyMap<string, string>,
): string {
  if (sender.sender.kind === 'task') {
    return `task:${sender.task?.id ?? sender.sender.id}`
  }
  if (sender.sessionId) {
    const owningTaskId = taskIdByStepSession.get(sender.sessionId)
    if (owningTaskId) return `task:${owningTaskId}`
  }
  if (sender.sender.kind === 'routine') {
    return `routine:${sender.routine?.id ?? routineKey(sender.hostId, sender.sender.id)}`
  }
  if (sender.sender.kind === 'bot') {
    const mainSessionId = sender.bot?.mainSessionId ?? sender.sessionId
    if (mainSessionId && sessionsById[mainSessionId]) {
      return `session:${rootSessionIdOf(mainSessionId, sessionsById)}`
    }
    return `inbox:${sender.key}`
  }
  if (sender.sessionId && sessionsById[sender.sessionId]) {
    return `session:${rootSessionIdOf(sender.sessionId, sessionsById)}`
  }
  return `inbox:${sender.key}`
}

/**
 * Resolves the canonical Overview/Inbox deduplication key for a blocking `InboxRequestItem`.
 */
export function canonicalWaitingKeyForRequest(
  req: InboxRequestItem,
  sessionsById: Readonly<Record<string, SessionSummary>>,
  taskIdByStepSession: ReadonlyMap<string, string>,
): string {
  if (req.source === 'task') return `task:${req.task.id}`
  const owningTaskId = taskIdByStepSession.get(req.sessionId)
  if (owningTaskId) return `task:${owningTaskId}`
  const routineId = req.summary.routine?.routineId
  if (routineId) return `routine:${routineKey(req.hostId, routineId)}`
  return `session:${rootSessionIdOf(req.sessionId, sessionsById)}`
}

export function indexSendersAndFailures(
  inboxSenders: readonly InboxSenderRow[],
  inboxById: Readonly<Record<string, AgentInboxItem>>,
  sessionsById: Readonly<Record<string, SessionSummary>>,
  taskIdByStepSession: ReadonlyMap<string, string>,
) {
  const senderBySession = new Map<string, InboxSenderRow>()
  const senderByTask = new Map<string, InboxSenderRow>()
  const senderByRoutine = new Map<string, InboxSenderRow>()
  const senderByBot = new Map<string, InboxSenderRow>()
  const putIfStronger = (map: Map<string, InboxSenderRow>, key: string, next: InboxSenderRow) => {
    const prev = map.get(key)
    if (!prev) {
      map.set(key, next)
      return
    }
    const prevWait = prev.hasHandOff && !prev.isMuted
    const nextWait = next.hasHandOff && !next.isMuted
    if (nextWait && !prevWait) {
      map.set(key, next)
    }
  }
  for (const sender of inboxSenders) {
    if (sender.task) {
      putIfStronger(senderByTask, sender.task.id, sender)
      continue
    }
    if (sender.routine) {
      putIfStronger(senderByRoutine, sender.routine.id, sender)
      continue
    }
    if (sender.sessionId) {
      const owningTaskId = taskIdByStepSession.get(sender.sessionId)
      if (owningTaskId) {
        putIfStronger(senderByTask, owningTaskId, sender)
      } else {
        const rootId = rootSessionIdOf(sender.sessionId, sessionsById)
        putIfStronger(senderBySession, rootId, sender)
      }
    }
    if (sender.sender.kind === 'bot' && sender.bot)
      putIfStronger(senderByBot, sender.bot.id, sender)
  }

  const failedInboxByRoutine = new Map<string, AgentInboxItem>()
  for (const msg of Object.values(inboxById)) {
    if (msg.kind !== 'failed' || !msg.routineId || msg.status !== 'open') continue
    const prev = failedInboxByRoutine.get(msg.routineId)
    if (!prev || msg.createdAt > prev.createdAt) failedInboxByRoutine.set(msg.routineId, msg)
  }

  return { senderBySession, senderByTask, senderByRoutine, senderByBot, failedInboxByRoutine }
}

/**
 * Pure single-source-of-truth projection of Overview waiting item keys, deduplicated by canonical
 * target (`task:<id>`, `routine:<id>`, `session:<rootId>`). Shared between the sidebar Overview
 * badge, the "While you were away" card, and the Overview list so all three counts always match.
 */
export interface OverviewWaitingTarget {
  /** Canonical dedup key (`session:<rootId>`, `task:<id>`, `routine:<id>`, `inbox:<senderKey>`). */
  key: string
  title: string
  kind: OverviewWorkKind
  agentId: AgentId | null
  hostId: string | null
  botId: string | null
  updatedAt: number
  senderKey: string | null
}

/**
 * Pure helper computing the canonical deduplicated waiting list across active sessions,
 * workflows, routines, and unmuted Inbox hand-offs/failures. Shared by the sidebar badge,
 * the docked Request Bar, the Away card, Overview waiting rows, and the Inbox Waiting group.
 */
export function collectOverviewWaitingTargets(input: {
  activityList: readonly ActivityItem[]
  routines: readonly RoutineView[]
  inboxSenders: readonly InboxSenderRow[]
  inboxById: Readonly<Record<string, AgentInboxItem>>
  sessionsById: Readonly<Record<string, SessionSummary>>
  tasksById: Readonly<Record<string, TaskSummary>>
  projects: ReturnType<typeof useProjectsStore.getState>['projects']
  hosts: readonly (string | null)[] | null
  awayHosts: ReadonlySet<string>
  clearedSessionIds?: ReadonlySet<string>
}): OverviewWaitingTarget[] {
  const {
    activityList,
    routines,
    inboxSenders,
    inboxById,
    sessionsById,
    tasksById,
    projects,
    hosts,
    awayHosts,
    clearedSessionIds,
  } = input
  const ownership = getProjectOwnershipIndex(projects)
  const taskIdByStepSession = buildTaskStepSessionMap(tasksById)
  const allTaskIdByStepSession = buildTaskStepSessionMap(tasksById, { includeArchived: true })
  const { senderBySession, senderByTask, senderByRoutine, senderByBot, failedInboxByRoutine } =
    indexSendersAndFailures(inboxSenders, inboxById, sessionsById, taskIdByStepSession)

  const byKey = new Map<string, OverviewWaitingTarget>()
  const activeSessionIds = new Set<string>()
  const put = (target: OverviewWaitingTarget) => {
    if (!byKey.has(target.key)) byKey.set(target.key, target)
  }

  for (const entry of activityList) {
    if (entry.kind === 'task') {
      const sender = senderByTask.get(entry.task.id) ?? null
      const taskWait =
        entry.task.status !== 'cancelled' &&
        (entry.bucket === 'waiting' || Boolean(sender?.hasHandOff && !sender.isMuted))
      if (taskWait) {
        put({
          key: `task:${entry.task.id}`,
          title: entry.task.title,
          kind: 'flow',
          agentId: entry.task.agents[0] ?? null,
          hostId: entry.hostId,
          botId: null,
          updatedAt: entry.updatedAt,
          senderKey: sender?.key ?? null,
        })
      }
      continue
    }
    const { summary } = entry.node
    activeSessionIds.add(summary.id)
    const subs = collectSubsessions(entry.node)
    const sender =
      senderBySession.get(summary.id) ??
      (summary.origin === 'bot_main' && entry.botId ? (senderByBot.get(entry.botId) ?? null) : null)
    const ownWaiting = entry.bucket === 'waiting' && !clearedSessionIds?.has(summary.id)
    const subWaiting = subs.some((sub) => sub.state === 'wait' && !clearedSessionIds?.has(sub.id))
    if (ownWaiting || subWaiting || Boolean(sender?.hasHandOff && !sender.isMuted)) {
      put({
        key: `session:${summary.id}`,
        title: sessionTitle(summary),
        kind: entry.botRole !== null ? 'bot' : 'chat',
        agentId: summary.agentId,
        hostId: entry.hostId,
        botId: summary.bot?.botId ?? sender?.bot?.id ?? null,
        updatedAt: entry.updatedAt,
        senderKey: sender?.key ?? null,
      })
    }
  }

  for (const routine of routines) {
    const hostId = routineHost(routine.id)
    if (hostId !== null && awayHosts.has(hostId)) continue
    const owner = routine.projectPath ? ownership.ownerForPath(routine.projectPath) : undefined
    if (owner && isProjectArchived(owner)) continue
    const failedInbox = failedInboxByRoutine.get(routine.id) ?? null
    const sender = senderByRoutine.get(routine.id) ?? null
    const hasOpenFail = failedInbox !== null && failedInbox.status === 'open'
    if (
      routine.activeRun?.status === 'waiting' ||
      hasOpenFail ||
      Boolean(sender?.hasHandOff && !sender.isMuted)
    ) {
      put({
        key: `routine:${routine.id}`,
        title: routine.name,
        kind: 'time',
        agentId: routine.agentId ?? null,
        hostId,
        botId: routine.botId ?? sender?.bot?.id ?? null,
        updatedAt: Math.max(
          routine.activeRun?.startedAt ?? 0,
          routine.lastRun?.endedAt ?? routine.lastRun?.startedAt ?? 0,
          failedInbox?.updatedAt ?? 0,
          routine.updatedAt,
        ),
        senderKey: sender?.key ?? null,
      })
    }
  }

  // Include non-archived sessions whose only waiting signal is an unmuted open Inbox hand-off.
  for (const summary of Object.values(sessionsById)) {
    if (summary.archivedAt != null || summary.prepared || summary.empty || summary.parentId) {
      continue
    }
    if (summary.origin === 'subagent' || summary.origin === 'routine') continue
    if (activeSessionIds.has(summary.id) || taskIdByStepSession.has(summary.id)) continue
    const sender = senderBySession.get(summary.id)
    if (!sender?.hasHandOff || sender.isMuted) continue
    const hostId = hostOfSession(summary)
    if (hosts ? !hosts.includes(hostId) : hostId !== null) continue
    if (hostId !== null && awayHosts.has(hostId)) continue
    if (!summary.scratch) {
      const owner = ownership.ownerForSession(summary)
      if (owner && isProjectArchived(owner)) continue
    }
    put({
      key: `session:${summary.id}`,
      title: sessionTitle(summary),
      kind: summary.origin === 'bot_main' || summary.origin === 'bot_work' ? 'bot' : 'chat',
      agentId: summary.agentId,
      hostId,
      botId: summary.bot?.botId ?? sender.bot?.id ?? null,
      updatedAt: Math.max(summary.updatedAt, sender.latestAt),
      senderKey: sender.key,
    })
  }

  // Include any remaining unmuted open Inbox todo senders whose underlying routine/Bot/session
  // is not currently listed above (e.g., idle Bot with pending delivery or unloaded routine).
  for (const sender of inboxSenders) {
    if (!sender.hasHandOff || sender.isMuted) continue
    if (hosts ? !hosts.includes(sender.hostId) : sender.hostId !== null) continue
    if (sender.hostId !== null && awayHosts.has(sender.hostId)) continue
    if (sender.projectPath) {
      const owner = ownership.ownerForPath(sender.projectPath)
      if (owner && isProjectArchived(owner)) continue
    }
    if (isCancelledOrArchivedTaskSender(sender, tasksById, sessionsById, allTaskIdByStepSession)) {
      continue
    }
    const key = canonicalWaitingKeyForSender(sender, sessionsById, taskIdByStepSession)
    put({
      key,
      title: sender.name,
      kind:
        sender.sender.kind === 'routine'
          ? 'time'
          : sender.sender.kind === 'bot'
            ? 'bot'
            : sender.sender.kind === 'task'
              ? 'flow'
              : 'chat',
      agentId: sender.agentId,
      hostId: sender.hostId,
      botId: sender.bot?.id ?? null,
      updatedAt: sender.latestAt,
      senderKey: sender.key,
    })
  }

  return [...byKey.values()].sort((a, b) => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key))
}

/**
 * Pure helper computing the canonical deduplicated waiting keys across active sessions,
 * workflows, routines, and unmuted Inbox hand-offs/failures.
 */
export function collectOverviewWaitingKeys(
  input: Parameters<typeof collectOverviewWaitingTargets>[0],
): Set<string> {
  return new Set(collectOverviewWaitingTargets(input).map((item) => item.key))
}

/** A waiting entry without its time, which orders the list and otherwise moves with every reply. */
export type OverviewWaitingEntry = Omit<OverviewWaitingTarget, 'updatedAt'>

interface WaitingState {
  activity: ActivityInputs
  /** What else the list is worked out from, by reference. */
  others: readonly unknown[]
  entries: readonly OverviewWaitingEntry[]
  /** The sessions the entries take their names and order from, as they were then. */
  shownFrom: ReadonlyMap<string, SessionSummary | undefined>
}

let waitingState: WaitingState | null = null

function otherWaitingInputs(): readonly unknown[] {
  const inbox = useAgentInboxStore.getState()
  const routines = useRoutinesStore.getState()
  const requests = useInboxRequestsStore.getState()
  return [
    inbox.byId,
    inbox.hosts,
    inbox.mutedByHost,
    inboxDeferTick(),
    useRemindersStore.getState().byId,
    useInboxUiStore.getState().optimisticCommits,
    routines.order,
    routines.byId,
    requests.answeredOptimistic,
    requests.bySession,
    i18n.language,
  ]
}

function sameWaitingEntries(
  a: readonly OverviewWaitingEntry[],
  b: readonly OverviewWaitingEntry[],
): boolean {
  return (
    a.length === b.length &&
    a.every((entry, i) => {
      const other = b[i]!
      return (
        entry.key === other.key &&
        entry.title === other.title &&
        entry.kind === other.kind &&
        entry.agentId === other.agentId &&
        entry.hostId === other.hostId &&
        entry.botId === other.botId &&
        entry.senderKey === other.senderKey
      )
    })
  )
}

/** The sessions behind the waiting entries: a change of any other leaves them as they are. */
function sessionsShownFrom(
  entries: readonly OverviewWaitingEntry[],
  activityList: readonly ActivityItem[],
  inboxSenders: readonly InboxSenderRow[],
  sessionsById: Readonly<Record<string, SessionSummary>>,
): Map<string, SessionSummary | undefined> {
  const from = new Map<string, SessionSummary | undefined>()
  const add = (id: string) => from.set(id, sessionsById[id])
  const keys = new Set<string>()
  const senderKeys = new Set<string>()
  for (const { key, senderKey } of entries) {
    keys.add(key)
    if (key.startsWith('session:')) add(key.slice('session:'.length))
    if (senderKey) senderKeys.add(senderKey)
  }
  for (const entry of activityList) {
    if (!keys.has(`${entry.kind}:${entry.id}`)) continue
    if (entry.kind === 'task') {
      for (const session of entry.stepSessions) add(session.id)
      continue
    }
    for (const node of [entry.node, ...entry.node.children]) {
      add(node.summary.id)
      for (const side of node.sides ?? []) add(side.id)
    }
  }
  for (const sender of inboxSenders) {
    if (sender.sessionId && senderKeys.has(sender.key)) add(sender.sessionId)
  }
  return from
}

/**
 * The waiting list, worked out once for every reader and again only when something it reads has
 * changed. Which entries there are follows the inputs alone; their names and order follow the
 * sessions behind them as well, which only a reader of the list (`named`) looks at.
 */
function readWaiting(named: boolean): readonly OverviewWaitingEntry[] {
  const activity = activityInputs()
  const others = otherWaitingInputs()
  const sessionsById = useSessionsStore.getState().byId
  const last = waitingState
  if (
    last?.activity === activity &&
    others.every((part, i) => part === last.others[i]) &&
    (!named || [...last.shownFrom].every(([id, summary]) => sessionsById[id] === summary))
  ) {
    return last.entries
  }

  const { items: activityList, hosts, away } = activityListOf(activity)
  const inboxSenders = inboxSendersNow()
  const { answeredOptimistic, bySession } = useInboxRequestsStore.getState()
  const targets = collectOverviewWaitingTargets({
    activityList,
    routines: shownRoutines(),
    inboxSenders,
    inboxById: useAgentInboxStore.getState().byId,
    sessionsById,
    tasksById: activity.tasks,
    projects: activity.projects,
    hosts,
    awayHosts: new Set(away),
    clearedSessionIds: optimisticallyClearedSessions(answeredOptimistic, sessionsById, bySession),
  })
  const entries = last && sameWaitingEntries(last.entries, targets) ? last.entries : targets
  waitingState = {
    activity,
    others,
    entries,
    shownFrom: sessionsShownFrom(entries, activityList, inboxSenders, sessionsById),
  }
  return entries
}

const waitingListeners = new Set<() => void>()
let unsubWaiting: (() => void)[] = []

function subscribeWaiting(listener: () => void): () => void {
  waitingListeners.add(listener)
  if (unsubWaiting.length === 0) {
    const notify = () => {
      for (const notified of waitingListeners) notified()
    }
    unsubWaiting = [
      subscribeActivityInputs(notify),
      subscribeInboxDefer(notify),
      useAgentInboxStore.subscribe(notify),
      useRemindersStore.subscribe(notify),
      useInboxUiStore.subscribe(notify),
      useRoutinesStore.subscribe(notify),
      useInboxRequestsStore.subscribe(notify),
      useLaunchLists.subscribe(notify),
    ]
  }
  return () => {
    waitingListeners.delete(listener)
    if (waitingListeners.size > 0) return
    for (const unsub of unsubWaiting) unsub()
    unsubWaiting = []
  }
}

const NOTHING_WAITING: readonly OverviewWaitingEntry[] = []
const reading = () => useLaunchLists.getState().reading

const waitingEntries = () => (reading() ? NOTHING_WAITING : readWaiting(true))
const waitingCount = () => (reading() ? 0 : readWaiting(false).length)

/**
 * Shared deduplicated waiting targets list matching `useOverviewNavBadge().waiting` and
 * `useOverviewModel().waitingItems` 1:1. Empty while a launch still reads what may wait.
 */
export function useOverviewWaitingTargets(): readonly OverviewWaitingEntry[] {
  return useSyncExternalStore(subscribeWaiting, waitingEntries, waitingEntries)
}

/**
 * Lightweight sidebar badge hook for the fixed Overview entry.
 * Deduplicates waiting items by canonical target (session / workflow / routine) so the sidebar
 * badge, the "While you were away" count, and the Overview list waiting rows always match.
 */
export function useOverviewNavBadge(): {
  waiting: number
  unread: number
  inboxWaiting: number
  inboxUnread: number
} {
  const unreadCompleted = useUnreadCompleted()
  const inbox = useInboxBadge()
  const waiting = useSyncExternalStore(subscribeWaiting, waitingCount, waitingCount)
  const readingInbox = useLaunchLists((s) => s.readingInbox)
  if (readingInbox) return { waiting, unread: 0, inboxWaiting: 0, inboxUnread: 0 }
  const unread = inbox.unread + unreadCompleted
  return {
    waiting,
    unread,
    inboxWaiting: inbox.handOffs,
    inboxUnread: inbox.unread,
  }
}
