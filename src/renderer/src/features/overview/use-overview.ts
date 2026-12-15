// Overview workbench hooks and UI store: active rows, blocking-only sidebar badge counts,
// workflow task view prefetching, and ephemeral Overview v2 workbench UI state.

import { useEffect, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { create } from 'zustand'
import type { SessionSummary } from '@shared/agent-host'
import { isBotRequestAwaitingApproval, isBotWorkProjectVisible } from '@shared/bots'
import {
  buildRunningNowTasks,
  countBlockingHomeBadge,
  type HomeTagTone,
  type OverviewTab,
  type RunningNowTaskItem,
} from '@shared/home-inbox'
import type { AgentId } from '@shared/thread'
import { createConcurrencyQueue, type QueueTask } from '@renderer/lib/async-queue'
import { basename } from '@renderer/lib/format'
import { routineHost } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { useBotsStore } from '@renderer/stores/bots'
import { useRoutinesStore } from '@renderer/stores/routines'
import {
  activeOverviewTree,
  childSummaries,
  runningNowSessionSummaries,
  sessionTitle,
  useSessionsStore,
  waitingSessionSummaries,
} from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { useThreadsStore } from '@renderer/stores/threads'
import { openOverview, THIS_COMPUTER } from '@renderer/stores/view'
import { liveActivityOf, type OverviewBadgeCounts } from './inbox-model'
import { overviewRows, type OverviewRow } from './model'

export type ReviewFilterKind = 'all' | 'permission' | 'plan' | 'delivery' | 'failure'
export type ContextDrawerTab = 'diff' | 'artifact' | 'thread'
export type LiveJobKind = 'workflow' | 'bot' | 'session' | 'routine'

export interface PanoramaLiveJob {
  id: string
  kind: LiveJobKind
  targetId: string
  sessionId: string | null
  runId: string | null
  botId: string | null
  agentId: AgentId | null
  agentHostId: string | null
  taskId: string | null
  projectPath: string
  projectLabel: string
  hostId: string | null
  title: string
  stepBadge: string | null
  shimmer: string
  startedAt: number
  state: 'needs-you' | 'running' | 'paused'
  canStop: boolean
  canPause: boolean
  canResume: boolean
}

function escalatedWorkSet(
  requestsById: ReturnType<typeof useBotsStore.getState>['requestsById'],
): ReadonlySet<string> {
  const set = new Set<string>()
  for (const req of Object.values(requestsById)) {
    if (isBotRequestAwaitingApproval(req) && req.sessionId) {
      set.add(req.sessionId)
    }
  }
  return set
}

/** Active workflow task rows only; avoids subscribing Overview to every session/bot/routine tick. */
export function useOverviewTaskRows(): OverviewRow[] {
  const tasks = useTasksStore((s) => s.summaries)
  return useMemo(() => overviewRows(tasks, []), [tasks])
}

/** Active rows (tasks, sessions, running routines) across all connected hosts. */
export function useOverviewRows(): OverviewRow[] {
  const tasks = useTasksStore((s) => s.summaries)
  const byId = useSessionsStore((s) => s.byId)
  const bots = useBotsStore((s) => s.byId)
  const requestsById = useBotsStore((s) => s.requestsById)
  const routines = useRoutinesStore((s) => s.byId)

  return useMemo(
    () =>
      overviewRows(tasks, activeOverviewTree(byId), escalatedWorkSet(requestsById), {
        bots,
        requestsById,
        routines,
        sessionsById: byId,
        routineSessions: runningNowSessionSummaries(byId),
        getChildren: (parentId) => childSummaries(byId, parentId),
        routineHostOf: routineHost,
      }),
    [tasks, byId, bots, requestsById, routines],
  )
}

let cachedBadge: {
  tasks: object
  byId: object
  waitingSessions: readonly SessionSummary[]
  bots: object
  tasksDependOnSessions: boolean
  counts: OverviewBadgeCounts
} | null = null

function tasksDependOnSessionMap(
  tasks: ReturnType<typeof useTasksStore.getState>['summaries'],
): boolean {
  for (const key in tasks) {
    const task = tasks[key]
    if (
      task &&
      task.archivedAt === null &&
      task.status === 'running' &&
      !task.error &&
      task.needsYou &&
      (!task.needKinds || task.needKinds.length === 0)
    ) {
      return true
    }
  }
  return false
}

function computeBadge(
  tasks: ReturnType<typeof useTasksStore.getState>['summaries'],
  byId: ReturnType<typeof useSessionsStore.getState>['byId'],
  bots: ReturnType<typeof useBotsStore.getState>['byId'],
): OverviewBadgeCounts {
  const waitingSessions = waitingSessionSummaries(byId)
  if (
    cachedBadge &&
    cachedBadge.tasks === tasks &&
    cachedBadge.bots === bots &&
    cachedBadge.waitingSessions === waitingSessions &&
    (!cachedBadge.tasksDependOnSessions || cachedBadge.byId === byId)
  ) {
    return cachedBadge.counts
  }
  const waiting = countBlockingHomeBadge(tasks, byId, bots, waitingSessions)
  const tasksDependOnSessions =
    cachedBadge && cachedBadge.tasks === tasks
      ? cachedBadge.tasksDependOnSessions
      : tasksDependOnSessionMap(tasks)
  const counts =
    cachedBadge && cachedBadge.counts.waiting === waiting ? cachedBadge.counts : { waiting }
  cachedBadge = { tasks, byId, waitingSessions, bots, tasksDependOnSessions, counts }
  return counts
}

/**
 * Sidebar Overview badge counts: `waiting` counts ONLY blocking items (`Needs you`) across every
 * connected host. Non-blocking `agentInbox` messages never increment this badge.
 */
export function useOverviewBadge(): OverviewBadgeCounts {
  const tasks = useTasksStore((s) => s.summaries)
  const bots = useBotsStore((s) => s.byId)
  return useSessionsStore((s) => computeBadge(tasks, s.byId, bots))
}

/** Blocking count for callers expecting a single number. */
export function useOverviewCount(): number {
  return useOverviewBadge().waiting
}

// Cap concurrent task detail fetches so opening Overview with many tasks avoids IPC bursts.
const taskViewQueue = createConcurrencyQueue(4)

/** Reads the full view of each active workflow task once, for its steps and documents. */
export function useTaskViews(rows: readonly OverviewRow[]): void {
  const ids = rows.flatMap((row) => (row.kind === 'task' ? [row.task.id] : [])).join('\n')
  useEffect(() => {
    if (!ids) return
    const { views, read } = useTasksStore.getState()
    const queued: QueueTask<void>[] = []
    for (const id of ids.split('\n')) {
      if (views[id]) continue
      queued.push(
        taskViewQueue.enqueue(
          () =>
            read(id).then(
              () => undefined,
              () => undefined,
            ),
          { hasFallback: true, fallback: undefined },
        ),
      )
    }
    return () => {
      for (const task of queued) task.cancelIfQueued()
    }
  }, [ids])
}

/** Whether a hostId (`null` = local host) passes Overview's host scope filter. */
export function matchesOverviewHostFilter(
  itemHostId: string | null,
  hostFilter: string | null,
): boolean {
  if (hostFilter === null) return true
  if (hostFilter === THIS_COMPUTER) return itemHostId === null
  return itemHostId === hostFilter
}

/** Projects all currently running/paused jobs across workflows, Bots, sessions, and routines. */
export function usePanoramaLiveJobs(hostFilter: string | null): PanoramaLiveJob[] {
  const { t } = useTranslation('overview')
  const { t: tr } = useTranslation('routines')
  const { t: ts } = useTranslation('sidebar')
  const sessionsById = useSessionsStore((s) => s.byId)
  const tasksById = useTasksStore((s) => s.summaries)
  const routinesById = useRoutinesStore((s) => s.byId)
  const botsById = useBotsStore((s) => s.byId)
  const requestsById = useBotsStore((s) => s.requestsById)
  const replicas = useThreadsStore((s) => s.replicas)

  return useMemo(() => {
    const baseItems: RunningNowTaskItem[] = buildRunningNowTasks({
      tasks: tasksById,
      sessionsById,
      candidateSessions: runningNowSessionSummaries(sessionsById),
      routines: routinesById,
      bots: botsById,
      requestsById,
      hostOfPath,
      routineHostOf: routineHost,
      sessionTitleOf: sessionTitle,
      labels: {
        waitingNeedsYou: t('home.runningNow.waitingOnYou'),
        runningStep: t('now.working'),
        startingStep: tr('state.starting'),
        pausedStep: t('home.runningNow.paused'),
        waitingBgStep: t('now.waitingBackground'),
        untitledRoutine: tr('routine.untitled'),
      },
    })

    const out: PanoramaLiveJob[] = []
    const seenSessions = new Set<string>()

    // 1. Active Bot dispatches (running / queued / received) so Bots always appear cleanly as kind 'bot'.
    for (const req of Object.values(requestsById)) {
      if (req.archivedAt !== null) continue
      if (req.status !== 'running' && req.status !== 'queued' && req.status !== 'received') continue
      const hostId = req.targetHostId ?? null
      if (!matchesOverviewHostFilter(hostId, hostFilter)) continue
      const bot = botsById[req.botId]
      const summary = req.sessionId ? sessionsById[req.sessionId] : undefined
      if (summary && !isBotWorkProjectVisible(summary, bot) && req.status !== 'running') continue
      if (req.sessionId) seenSessions.add(req.sessionId)
      const liveText =
        req.sessionId && replicas[req.sessionId]?.state
          ? liveActivityOf(replicas[req.sessionId]!.state, req.projectPath)
          : null
      out.push({
        id: `botreq:${req.id}`,
        kind: 'bot',
        targetId: req.id,
        sessionId: req.sessionId,
        runId: null,
        botId: req.botId,
        agentId: req.agentId,
        agentHostId: hostId,
        taskId: null,
        projectPath: req.projectPath,
        projectLabel: req.projectName || basename(hostPath(req.projectPath)),
        hostId,
        title: req.title,
        stepBadge: bot?.name ?? t('workbench.panorama.live.kind.bot'),
        shimmer: liveText || t('now.working'),
        startedAt: req.startedAt ?? req.updatedAt,
        state: 'running',
        canStop: Boolean(req.sessionId),
        canPause: false,
        canResume: false,
      })
    }

    // 2. Remaining items from buildRunningNowTasks (workflows, sessions, routines).
    for (const item of baseItems) {
      if (!matchesOverviewHostFilter(item.hostId, hostFilter)) continue
      if (item.sessionId && seenSessions.has(item.sessionId)) continue

      if (item.kind === 'task') {
        const task = tasksById[item.targetId]
        const stepProgress = item.total > 0 ? `${item.done}/${item.total}` : null
        out.push({
          id: item.id,
          kind: 'workflow',
          targetId: item.targetId,
          sessionId: item.sessionId,
          runId: null,
          botId: null,
          agentId: null,
          agentHostId: item.hostId,
          taskId: item.targetId,
          projectPath: item.projectPath,
          projectLabel: item.projectPath
            ? basename(hostPath(item.projectPath))
            : ts('project.noProject'),
          hostId: item.hostId,
          title: item.title,
          stepBadge: stepProgress
            ? `${t('workbench.panorama.live.kind.workflow')} · ${stepProgress}`
            : t('workbench.panorama.live.kind.workflow'),
          shimmer: item.step,
          startedAt: task?.createdAt ?? item.updatedAt,
          state: item.state === 'done' ? 'running' : item.state,
          canStop: false,
          canPause: item.canPause,
          canResume: false,
        })
        continue
      }

      if (item.kind === 'routine') {
        const routine = routinesById[item.targetId]
        const run = routine?.activeRun
        out.push({
          id: item.id,
          kind: 'routine',
          targetId: item.targetId,
          sessionId: item.sessionId,
          runId: item.runId,
          botId: routine?.botId ?? null,
          agentId: routine?.agentId ?? null,
          agentHostId: item.hostId,
          taskId: null,
          projectPath: item.projectPath,
          projectLabel: item.projectPath
            ? basename(hostPath(item.projectPath))
            : ts('project.noProject'),
          hostId: item.hostId,
          title: item.title,
          stepBadge: t('workbench.panorama.live.kind.routine'),
          shimmer: item.step,
          startedAt: run?.startedAt ?? item.updatedAt,
          state: 'running',
          canStop: Boolean(item.runId),
          canPause: false,
          canResume: false,
        })
        continue
      }

      const summary = sessionsById[item.targetId]
      const isBotSession = summary?.origin === 'bot_main' || summary?.origin === 'bot_work'
      const liveText =
        summary && replicas[summary.id]?.state
          ? liveActivityOf(replicas[summary.id]!.state, summary.projectPath)
          : null
      out.push({
        id: item.id,
        kind: isBotSession ? 'bot' : 'session',
        targetId: item.targetId,
        sessionId: item.targetId,
        runId: null,
        botId: summary?.bot?.botId ?? null,
        agentId: summary?.agentId ?? null,
        agentHostId: item.hostId,
        taskId: summary?.task?.taskId ?? null,
        projectPath: item.projectPath,
        projectLabel: summary?.scratch
          ? ts('project.noProject')
          : item.projectPath
            ? basename(hostPath(item.projectPath))
            : ts('project.noProject'),
        hostId: item.hostId,
        title: item.title,
        stepBadge: isBotSession
          ? t('workbench.panorama.live.kind.bot')
          : t('workbench.panorama.live.kind.session'),
        shimmer: liveText || item.step,
        startedAt: summary?.turnStartedAt ?? summary?.updatedAt ?? item.updatedAt,
        state: item.state === 'done' ? 'running' : item.state,
        canStop: item.canPause,
        canPause: false,
        canResume: item.canResume,
      })
    }

    return out
  }, [
    tasksById,
    sessionsById,
    routinesById,
    botsById,
    requestsById,
    replicas,
    hostFilter,
    t,
    tr,
    ts,
  ])
}

/** Locally captured record of a blocking request or Bot delivery resolved during this session. */
export interface DoneBlockingItem {
  key: string
  sessionId: string | null
  taskId: string | null
  projectPath: string
  hostId: string | null
  agentId: AgentId | null
  agentHostId: string | null
  botId: string | null
  title: string
  taskTitle: string
  context?: string
  note?: string
  tagLabel: string
  tagTone: HomeTagTone
  askedAt: number
  answeredAt: number
  answerLabel: string
  declined: boolean
  facts?: { label: string; value: string; mono?: boolean }[]
}

/** Ephemeral Overview workbench UI state kept across route switches and reset on sidebar re-click. */
interface OverviewUiStore {
  tab: OverviewTab
  /** True once the user manually chooses a tab or opens a specific decision; false allows smart landing. */
  tabLocked: boolean
  /** `null` = all computers, `THIS_COMPUTER` = local computer, or remote host id. */
  hostFilter: string | null
  pickedOpen: string | null
  pickedDone: string | null
  enlargedKey: string | null
  queueFilter: ReviewFilterKind
  drawerOpen: boolean
  drawerTab: ContextDrawerTab
  drawerArtifactId: string | null
  deferredBlocking: Record<string, number>
  recentDoneBlocking: DoneBlockingItem[]
  dismissedAlerts: string[]
  setTab(tab: OverviewTab, manual?: boolean): void
  setHostFilter(hostFilter: string | null): void
  setPicked(tab: 'open' | 'review' | 'done', key: string | null): void
  setEnlargedKey(key: string | null): void
  setQueueFilter(filter: ReviewFilterKind): void
  setDrawerOpen(open: boolean): void
  setDrawerTab(tab: ContextDrawerTab): void
  openDrawer(tab: ContextDrawerTab, artifactId?: string | null): void
  toggleDrawer(): void
  deferBlocking(key: string): void
  recordDoneBlocking(item: DoneBlockingItem): void
  dismissAlert(key: string): void
  resetSessionView(): void
}

const MAX_RECENT_DONE_BLOCKING = 50

export const useOverviewUiStore = create<OverviewUiStore>()((set) => ({
  tab: 'review',
  tabLocked: false,
  hostFilter: null,
  pickedOpen: null,
  pickedDone: null,
  enlargedKey: null,
  queueFilter: 'all',
  drawerOpen: false,
  drawerTab: 'diff',
  drawerArtifactId: null,
  deferredBlocking: {},
  recentDoneBlocking: [],
  dismissedAlerts: [],
  setTab: (tab, manual = true) =>
    set((s) => ({
      tab,
      tabLocked: manual ? true : s.tabLocked,
      enlargedKey: null,
      drawerOpen: tab === 'review' ? s.drawerOpen : false,
    })),
  setHostFilter: (hostFilter) => set({ hostFilter }),
  setPicked: (tab, key) => set(tab === 'done' ? { pickedDone: key } : { pickedOpen: key }),
  setEnlargedKey: (enlargedKey) => set({ enlargedKey }),
  setQueueFilter: (queueFilter) => set({ queueFilter }),
  setDrawerOpen: (drawerOpen) => set({ drawerOpen }),
  setDrawerTab: (drawerTab) => set({ drawerTab }),
  openDrawer: (drawerTab, artifactId = null) =>
    set({
      drawerOpen: true,
      drawerTab,
      ...(artifactId !== null ? { drawerArtifactId: artifactId } : {}),
    }),
  toggleDrawer: () => set((s) => ({ drawerOpen: !s.drawerOpen })),
  deferBlocking: (key) =>
    set((s) => ({
      deferredBlocking: { ...s.deferredBlocking, [key]: Date.now() },
    })),
  recordDoneBlocking: (item) =>
    set((s) => ({
      recentDoneBlocking: [
        item,
        ...s.recentDoneBlocking.filter((existing) => existing.key !== item.key),
      ].slice(0, MAX_RECENT_DONE_BLOCKING),
    })),
  dismissAlert: (key) =>
    set((s) =>
      s.dismissedAlerts.includes(key)
        ? s
        : { dismissedAlerts: [...s.dismissedAlerts, key].slice(-30) },
    ),
  resetSessionView: () =>
    set({
      tabLocked: false,
      enlargedKey: null,
      drawerOpen: false,
      queueFilter: 'all',
    }),
}))

/** Opens Overview with a specific blocking request selected (and optionally enlarged for comparison). */
export function openOverviewDecision(sessionId: string, entryId: string, enlarge = false): void {
  const key = `${sessionId}:${entryId}`
  useOverviewUiStore.setState({
    tab: 'review',
    tabLocked: true,
    queueFilter: 'all',
    pickedOpen: key,
    enlargedKey: enlarge ? key : null,
  })
  openOverview()
}
