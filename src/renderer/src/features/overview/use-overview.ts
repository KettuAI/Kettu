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
  matchesOverviewHostFilter,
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
import { openOverview } from '@renderer/stores/view'
import { modelWaitText, type OverviewBadgeCounts } from './inbox-model'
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
  /** What it is on, shown until its session's thread says something newer. */
  shimmer: string
  /** `shimmer` says that its model is waited for, which goes before what the thread says. */
  modelWait?: boolean
  startedAt: number
  state: 'needs-you' | 'running' | 'paused'
  canStop: boolean
  canCancel: boolean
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

export { matchesOverviewHostFilter }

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
        subSessionsRunning: (count) => t('now.subSessionsRunning', { count }),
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
      const modelWait = modelWaitText(t, summary)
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
        shimmer: modelWait ?? t('now.working'),
        modelWait: modelWait !== null,
        startedAt: req.startedAt ?? req.updatedAt,
        state: 'running',
        canStop: Boolean(req.sessionId),
        canCancel: false,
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
          canCancel: item.canCancel,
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
          canCancel: false,
          canResume: false,
        })
        continue
      }

      const summary = sessionsById[item.targetId]
      const isBotSession = summary?.origin === 'bot_main' || summary?.origin === 'bot_work'
      const modelWait = modelWaitText(t, summary)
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
        shimmer: modelWait ?? item.step,
        modelWait: modelWait !== null,
        startedAt: summary?.turnStartedAt ?? summary?.updatedAt ?? item.updatedAt,
        state: item.state === 'done' ? 'running' : item.state,
        canStop: item.canPause,
        canCancel: false,
        canResume: item.canResume,
      })
    }

    return out
  }, [tasksById, sessionsById, routinesById, botsById, requestsById, hostFilter, t, tr, ts])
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
  /** Until when each request was put off. */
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
  /** Puts a request at the end of the queue until a time. */
  deferBlocking(key: string, until: number): void
  recordDoneBlocking(item: DoneBlockingItem): void
  updateDoneBlockingNote(key: string, note: string): void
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
  deferBlocking: (key, until) =>
    set((s) => ({
      deferredBlocking: { ...s.deferredBlocking, [key]: until },
    })),
  recordDoneBlocking: (item) =>
    set((s) => ({
      recentDoneBlocking: [
        item,
        ...s.recentDoneBlocking.filter((existing) => existing.key !== item.key),
      ].slice(0, MAX_RECENT_DONE_BLOCKING),
    })),
  updateDoneBlockingNote: (key, note) =>
    set((s) => ({
      recentDoneBlocking: s.recentDoneBlocking.map((item) =>
        item.key === key ? { ...item, note } : item,
      ),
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
