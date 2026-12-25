// Overview View 2 · Panorama (1040px centered single column):
// 1. Top 4 Pulse Cards (Needs review, Running in parallel, Computers/Local load via watchLoad, Plan quota ring)
// 2. Live Work (direct flat list with type filters, shimmer status, live elapsed timer, Cancel/Takeover/Stop/Resume/Open)
// 3. Recent Delivery Wall (last 24h read-only: PRs & completed deliveries + recent Artifact paper thumbnails)
// 4. Bots & Upcoming Routines (2-column footer; auto-hides empty column or whole section)

import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import {
  ArrowRight01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  GitMergeIcon,
  GitPullRequestIcon,
  PlusSignIcon,
} from '@hugeicons/core-free-icons'
import { useTranslation } from 'react-i18next'
import { useShallow } from 'zustand/react/shallow'
import type { SessionPullRequest } from '@shared/agent-host'
import { artifactModifiedAt, compareArtifactsByModifiedAt } from '@shared/artifacts'
import { botDeliveryMerged, botDeliveryPr } from '@shared/bot-delivery'
import { discardedDeliverySessions, isRecentBotDelivery } from '@shared/home-inbox'
import { isLimitExhausted } from '@shared/plan-limits'
import { isActiveRun } from '@shared/routines'
import { Icon } from '@renderer/components/affect/app-shell'
import { AgentMark } from '@renderer/components/agents/agent-mark'
import { Bar } from '@renderer/components/ui/bar'
import { Button } from '@renderer/components/ui/button'
import { Ring } from '@renderer/components/ui/ring'
import { Skeleton } from '@renderer/components/ui/skeleton'
import { toast } from '@renderer/components/ui/toast'
import { artifactData } from '@renderer/features/artifacts/artifact-data'
import { KIND_ICON } from '@renderer/features/artifacts/kinds'
import { artifactKind, type ArtifactKind } from '@renderer/features/artifacts/model'
import { BotAvatar } from '@renderer/features/bots/bot-avatar'
import { openBotChat } from '@renderer/features/bots/open-bot-chat'
import { sessionLinkProps } from '@renderer/features/session/open-link'
import { planResetShort } from '@renderer/features/sidebar/plan-usage'
import { sessionPullRequests } from '@renderer/features/sidebar/session-prs'
import type { PartButton } from '@renderer/features/theme-components/data'
import { CancelTaskDialog } from '@renderer/features/tasks/task-menu'
import { TaskRing } from '@renderer/features/tasks/task-ring'
import { Glyph } from '@renderer/features/shell/glyph'
import { HostCardSlot } from '@renderer/features/slots/card-slot'
import { opensOnPress } from '@renderer/features/theme-components/opens-on-press'
import { ThemePart } from '@renderer/features/theme-components/theme-part'
import { basename, clockTime, limitShort, longAgo, shortDuration } from '@renderer/lib/format'
import { artifactHost, botHost, errorMessage, host, routineHost } from '@renderer/lib/host'
import { hostOfPath, hostPath } from '@renderer/lib/host-paths'
import { pageGlide } from '@renderer/lib/row-glide'
import { accountAgents, tightestAccountOf } from '@renderer/lib/plan-readings'
import { useNow } from '@renderer/lib/use-now'
import {
  useAgentProvidersStore,
  withOfficialDisabledAgents,
} from '@renderer/stores/agent-providers'
import { agentsOn, listedAgents, useAgentsStore, usePlanReadings } from '@renderer/stores/agents'
import { artifactListShown, useArtifactsStore } from '@renderer/stores/artifacts'
import { useBotsStore } from '@renderer/stores/bots'
import { useHostLoadStore, watchLoad } from '@renderer/stores/host-load'
import { isAway, otherHosts, useHostsStore } from '@renderer/stores/hosts'
import { useRoutinesStore } from '@renderer/stores/routines'
import { useSessionsStore } from '@renderer/stores/sessions'
import { useTasksStore } from '@renderer/stores/tasks'
import { useThreadsStore } from '@renderer/stores/threads'
import {
  openArtifact,
  openArtifacts,
  openNewSession,
  openRoutine,
  openRoutines,
  openSession,
  openTask,
  openUsage,
  THIS_COMPUTER,
} from '@renderer/stores/view'
import { useHostName, useNamesHosts } from '@renderer/stores/window-host'
import { liveActivityOf } from './inbox-model'
import { PendingReminders } from './reminders'
import { useReminders } from './use-reminders'
import { OverviewCard, OverviewRow } from './overview-parts'
import { matchesOverviewHostFilter, type LiveJobKind, type PanoramaLiveJob } from './use-overview'
import { clearBeat, setBeatInterval } from '@renderer/lib/beat'

const glideLive = pageGlide('.k-ov-live-row')
const glideDeliveries = pageGlide('.k-ov-pr-row')
const glideBots = pageGlide('.k-ov-bot-row')
const glideRoutines = pageGlide('.k-ov-routine-row')

const NO_METERS: readonly [] = []
const DAY_MS = 24 * 60 * 60_000

type LiveJobFilter = 'all' | LiveJobKind

export interface PanoramaReviewCounts {
  blocking: number
  delivery: number
  failure: number
  total: number
}

interface DeliveryPrRow {
  key: string
  kind: 'pr' | 'task' | 'bot'
  state: 'merged' | 'open' | 'draft' | 'done'
  title: string
  repoLabel: string
  numberLabel: string | null
  statsLabel: string | null
  ciState: 'ok' | 'fail' | null
  at: number
  url?: string
  sessionId?: string | null
  taskId?: string | null
  botId?: string | null
}

/** What a running job is on now, followed here so a streamed reply re-renders one line, not the page. */
function JobActivity({ job }: { job: PanoramaLiveJob }) {
  const live = useThreadsStore((s) =>
    job.sessionId && !job.modelWait && (job.kind === 'bot' || job.kind === 'session')
      ? liveActivityOf(s.replicas[job.sessionId]?.state, job.projectPath)
      : null,
  )
  return live || job.shimmer
}

export function PanoramaView({
  hostFilter,
  loading,
  reviewCounts,
  liveJobs,
  onGoToReview,
}: {
  hostFilter: string | null
  loading: boolean
  reviewCounts: PanoramaReviewCounts
  liveJobs: readonly PanoramaLiveJob[]
  onGoToReview: () => void
}) {
  const { t } = useTranslation('overview')
  const { t: ts } = useTranslation('sidebar')
  const now = useNow()
  const namesHosts = useNamesHosts()
  const hostName = useHostName()
  const remotes = useHostsStore(otherHosts)
  const liveSectionRef = useRef<HTMLDivElement>(null)

  const [jobFilter, setJobFilter] = useState<LiveJobFilter>('all')
  const [tickNow, setTickNow] = useState(() => Date.now())
  const [busyJobIds, setBusyJobIds] = useState<ReadonlySet<string>>(() => new Set())
  const [runningRoutineIds, setRunningRoutineIds] = useState<ReadonlySet<string>>(() => new Set())
  const [cancelTaskId, setCancelTaskId] = useState<string | null>(null)
  const busyJobIdsRef = useRef<Set<string>>(new Set())
  const runningRoutineIdsRef = useRef<Set<string>>(new Set())
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Tick every second only when there are live jobs so elapsed durations advance smoothly.
  const hasRunningJobs = liveJobs.some((j) => j.state === 'running' || j.state === 'needs-you')
  useEffect(() => {
    if (!hasRunningJobs) return
    const timer = setBeatInterval(() => setTickNow(Date.now()), 1000)
    return () => clearBeat(timer)
  }, [hasRunningJobs])

  // Subscribe to artifact list updates while Panorama is mounted.
  useEffect(() => {
    artifactListShown(true)
    return () => artifactListShown(false)
  }, [])

  // Subscribe to live host load (`watchLoad`) for online visible hosts while Panorama is mounted,
  // and unsubscribe every lease cleanly on unmount.
  const watchedHostIds = useMemo<(string | null)[]>(() => {
    const ids: (string | null)[] = []
    if (matchesOverviewHostFilter(null, hostFilter)) ids.push(null)
    for (const remote of remotes) {
      if (!isAway(remote.connection) && matchesOverviewHostFilter(remote.id, hostFilter)) {
        ids.push(remote.id)
      }
    }
    return ids
  }, [remotes, hostFilter])

  const watchedKey = watchedHostIds.map((id) => id ?? '__local__').join('\n')
  useEffect(() => {
    const stops = watchedHostIds.map((id) => watchLoad(id))
    return () => {
      for (const stop of stops) stop()
    }
  }, [watchedKey]) // eslint-disable-line react-hooks/exhaustive-deps

  // Live host load readings.
  const liveLoads = useHostLoadStore((s) => s.live)
  const hostMetrics = useMemo(() => {
    const totalVisibleHosts =
      (matchesOverviewHostFilter(null, hostFilter) ? 1 : 0) +
      remotes.filter((h) => matchesOverviewHostFilter(h.id, hostFilter)).length
    const onlineCount = watchedHostIds.length
    const offlineCount = Math.max(0, totalVisibleHosts - onlineCount)
    let peakCpu: number | null = null
    let peakMem: number | null = null
    for (const hid of watchedHostIds) {
      const reading = liveLoads[hid ?? '']?.load
      if (!reading) continue
      const cpu = Math.round(reading.cpu.percent)
      const mem =
        reading.memory.total > 0
          ? Math.round((reading.memory.used / reading.memory.total) * 100)
          : 0
      if (peakCpu === null || cpu > peakCpu) peakCpu = cpu
      if (peakMem === null || mem > peakMem) peakMem = mem
    }
    return {
      multiHost: namesHosts && hostFilter === null,
      totalVisibleHosts,
      onlineCount,
      offlineCount,
      peakCpu,
      peakMem,
    }
  }, [watchedHostIds, liveLoads, namesHosts, hostFilter, remotes])

  // The hosts the filter leaves, for the tightest plan quota and the cards of plugins.
  const shownHostIds = useMemo<(string | null)[]>(() => {
    if (hostFilter === THIS_COMPUTER) return [null]
    if (hostFilter !== null) return [hostFilter]
    return [null, ...remotes.map((h) => h.id)]
  }, [hostFilter, remotes])
  const hostAgentLists = useAgentsStore(
    useShallow((s) => shownHostIds.map((id) => agentsOn(s, id))),
  )
  const readings = usePlanReadings()
  const providersByHost = useAgentProvidersStore((s) => s.byHost)

  const quota = useMemo(() => {
    const accounts = accountAgents(
      shownHostIds.map((hostId, idx) => ({
        hostId,
        agents: withOfficialDisabledAgents(
          listedAgents(hostAgentLists[idx]!),
          providersByHost,
          hostId,
        ),
      })),
      readings,
    )
    const tightest = tightestAccountOf(
      accounts,
      now,
      hostFilter === THIS_COMPUTER ? null : hostFilter,
    )
    if (!tightest) return null
    const pct = Math.min(100, Math.max(0, Math.round(tightest.limit.usedPercent ?? 0)))
    const reached = isLimitExhausted(tightest.limit, now)
    const tone: 'ok' | 'warn' | 'bad' = tightest.limit.extraUsage
      ? 'warn'
      : reached || pct >= 90
        ? 'bad'
        : pct >= 70
          ? 'warn'
          : 'ok'
    const resetShort = tightest.limit.resetsAt ? planResetShort(tightest.limit.resetsAt, now) : null
    return {
      percent: pct,
      reached,
      tone,
      accountName: tightest.account.name,
      windowLabel: limitShort(tightest.limit),
      resetShort,
    }
  }, [shownHostIds, hostAgentLists, providersByHost, readings, now, hostFilter])

  // Live jobs breakdown & filter.
  const jobCounts = useMemo(() => {
    const counts = { workflow: 0, bot: 0, session: 0, routine: 0 }
    for (const j of liveJobs) counts[j.kind] += 1
    return counts
  }, [liveJobs])

  const liveBreakdownText = useMemo(() => {
    if (liveJobs.length === 0) return t('workbench.panorama.pulse.liveIdle')
    const parts: string[] = []
    if (jobCounts.workflow > 0)
      parts.push(t('workbench.panorama.pulse.liveWorkflow', { count: jobCounts.workflow }))
    if (jobCounts.bot > 0)
      parts.push(t('workbench.panorama.pulse.liveBot', { count: jobCounts.bot }))
    if (jobCounts.session > 0)
      parts.push(t('workbench.panorama.pulse.liveSession', { count: jobCounts.session }))
    if (jobCounts.routine > 0)
      parts.push(t('workbench.panorama.pulse.liveRoutine', { count: jobCounts.routine }))
    return parts.join(t('separator'))
  }, [liveJobs.length, jobCounts, t])

  const filteredLiveJobs = useMemo(
    () => (jobFilter === 'all' ? liveJobs : liveJobs.filter((j) => j.kind === jobFilter)),
    [liveJobs, jobFilter],
  )

  // Recent Delivery Wall (last 24 hours, read-only).
  const sessionsById = useSessionsStore((s) => s.byId)
  const tasksById = useTasksStore((s) => s.summaries)
  const botsById = useBotsStore((s) => s.byId)
  const requestsById = useBotsStore((s) => s.requestsById)
  const artifactsList = useArtifactsStore((s) => s.list)
  const cutoff24h = now - DAY_MS

  const recentDeliveries = useMemo<DeliveryPrRow[]>(() => {
    const rows: DeliveryPrRow[] = []
    const seenUrls = new Set<string>()
    const discarded = discardedDeliverySessions(Object.values(requestsById))

    // 1. Pull requests from sessions active in the last 24h.
    for (const summary of Object.values(sessionsById)) {
      if (summary.archivedAt !== null || summary.updatedAt < cutoff24h) continue
      if (discarded.has(summary.id)) continue
      const hid = hostOfPath(summary.projectPath)
      if (!matchesOverviewHostFilter(hid, hostFilter)) continue
      const prs: SessionPullRequest[] = sessionPullRequests(summary)
      for (const pr of prs) {
        if (seenUrls.has(pr.url)) continue
        seenUrls.add(pr.url)
        rows.push({
          key: `pr:${pr.url}`,
          kind: 'pr',
          state: pr.state === 'merged' ? 'merged' : pr.state === 'draft' ? 'draft' : 'open',
          title: summary.title?.trim() || `${pr.owner}/${pr.repo} #${pr.number}`,
          repoLabel: pr.repo,
          numberLabel: `#${pr.number}`,
          statsLabel: null,
          ciState: pr.failing ? 'fail' : pr.state === 'merged' ? 'ok' : 'ok',
          at: summary.updatedAt,
          url: pr.url,
          sessionId: summary.id,
        })
      }
    }

    // 2. Completed workflow tasks in the last 24h.
    for (const task of Object.values(tasksById)) {
      if (task.archivedAt !== null || task.status !== 'done' || task.updatedAt < cutoff24h) continue
      const hid = hostOfPath(task.projectPath)
      if (!matchesOverviewHostFilter(hid, hostFilter)) continue
      rows.push({
        key: `task:${task.id}`,
        kind: 'task',
        state: 'done',
        title: task.title,
        repoLabel: task.workflowName || basename(hostPath(task.projectPath)),
        numberLabel: null,
        statsLabel: t('workbench.panorama.delivery.taskDone'),
        ciState: 'ok',
        at: task.updatedAt,
        taskId: task.id,
      })
    }

    // 3. Completed Bot deliveries in the last 24h (without those still to decide or discarded).
    for (const req of Object.values(requestsById)) {
      if (!isRecentBotDelivery(req)) continue
      const at = req.delivery?.reportedAt ?? req.endedAt ?? req.updatedAt
      if (at < cutoff24h) continue
      const hid = req.targetHostId ?? null
      if (!matchesOverviewHostFilter(hid, hostFilter)) continue
      const prNum = botDeliveryPr(req.delivery)
      const merged = botDeliveryMerged(req.delivery)
      rows.push({
        key: `bot:${req.id}`,
        kind: 'bot',
        state: merged ? 'merged' : prNum ? 'open' : 'done',
        title: req.delivery?.summary || req.title,
        repoLabel: req.projectName || basename(hostPath(req.projectPath)),
        numberLabel: prNum ? `#${prNum}` : null,
        statsLabel:
          req.delivery && (req.delivery.added !== null || req.delivery.removed !== null)
            ? `+${req.delivery.added ?? 0} −${req.delivery.removed ?? 0}`
            : t('workbench.panorama.delivery.botDone'),
        ciState: 'ok',
        at,
        botId: req.botId,
        sessionId: req.sessionId,
      })
    }

    return rows.sort((a, b) => b.at - a.at).slice(0, 6)
  }, [sessionsById, tasksById, requestsById, cutoff24h, hostFilter, t])

  const recentArtifacts = useMemo(() => {
    if (!artifactsList) return []
    return artifactsList
      .filter((art) => {
        if (art.deletedAt !== null) return false
        const modifiedAt = artifactModifiedAt(art)
        if (modifiedAt === null || modifiedAt < cutoff24h) return false
        const hid = artifactHost(art.id)
        return matchesOverviewHostFilter(hid, hostFilter)
      })
      .sort(compareArtifactsByModifiedAt)
      .slice(0, 6)
  }, [artifactsList, cutoff24h, hostFilter])

  // Enabled Bots & Upcoming Routines (Section 4).
  const botsHomes = useBotsStore((s) => s.homes)
  const enabledBots = useMemo(() => {
    return Object.values(botsById)
      .filter((bot) => {
        if (bot.paused) return false
        const hid = botsHomes[bot.id] ?? botHost(bot.id)
        return matchesOverviewHostFilter(hid, hostFilter)
      })
      .sort(
        (a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) || a.name.localeCompare(b.name),
      )
      .slice(0, 6)
  }, [botsById, botsHomes, hostFilter])

  const routinesById = useRoutinesStore((s) => s.byId)
  const upcomingRoutines = useMemo(() => {
    return Object.values(routinesById)
      .filter((rt) => {
        if (!rt.enabled || rt.state !== 'on' || rt.nextRunAt === null || rt.nextRunAt <= now) {
          return false
        }
        const hid = (rt.projectPath ? hostOfPath(rt.projectPath) : null) ?? routineHost(rt.id)
        return matchesOverviewHostFilter(hid, hostFilter)
      })
      .sort((a, b) => (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity))
      .slice(0, 3)
  }, [routinesById, now, hostFilter])

  const addBusyJob = (jobId: string): boolean => {
    if (busyJobIdsRef.current.has(jobId)) return false
    busyJobIdsRef.current.add(jobId)
    setBusyJobIds((prev) => {
      if (prev.has(jobId)) return prev
      const next = new Set(prev)
      next.add(jobId)
      return next
    })
    return true
  }

  const removeBusyJob = (jobId: string): void => {
    busyJobIdsRef.current.delete(jobId)
    if (!mountedRef.current) return
    setBusyJobIds((prev) => {
      if (!prev.has(jobId)) return prev
      const next = new Set(prev)
      next.delete(jobId)
      return next
    })
  }

  const addRunningRoutine = (routineId: string): boolean => {
    if (runningRoutineIdsRef.current.has(routineId)) return false
    runningRoutineIdsRef.current.add(routineId)
    setRunningRoutineIds((prev) => {
      if (prev.has(routineId)) return prev
      const next = new Set(prev)
      next.add(routineId)
      return next
    })
    return true
  }

  const removeRunningRoutine = (routineId: string): void => {
    runningRoutineIdsRef.current.delete(routineId)
    if (!mountedRef.current) return
    setRunningRoutineIds((prev) => {
      if (!prev.has(routineId)) return prev
      const next = new Set(prev)
      next.delete(routineId)
      return next
    })
  }

  const cancelTargetTask = useMemo(() => {
    if (loading || !cancelTaskId) return null
    const liveJob = liveJobs.find(
      (job) => job.kind === 'workflow' && job.taskId === cancelTaskId && job.canCancel,
    )
    if (!liveJob || busyJobIds.has(liveJob.id)) return null
    const summary = tasksById[cancelTaskId]
    if (!summary || summary.archivedAt !== null || summary.status !== 'running') return null
    return summary
  }, [loading, cancelTaskId, liveJobs, busyJobIds, tasksById])

  // Dismiss stale confirmation state immediately when the workflow finishes, leaves running,
  // disappears, or starts cancelling, so a later return to running never reopens an old dialog.
  if (cancelTaskId !== null && cancelTargetTask === null) {
    setCancelTaskId(null)
  }

  const handleRequestCancelWorkflow = (job: PanoramaLiveJob) => {
    if (job.kind !== 'workflow' || !job.canCancel || !job.taskId) return
    if (busyJobIdsRef.current.has(job.id)) return
    const task = tasksById[job.taskId]
    if (!task || task.archivedAt !== null || task.status !== 'running') return
    setCancelTaskId(task.id)
  }

  const handleStopJob = async (job: PanoramaLiveJob) => {
    if (job.kind === 'workflow') return
    if (!addBusyJob(job.id)) return
    try {
      if (job.kind === 'routine' && job.runId) {
        await useRoutinesStore.getState().cancelRun(job.targetId, job.runId)
      } else if (job.sessionId) {
        await host('sessions.cancel', { sessionId: job.sessionId })
      }
      toast(t('workbench.panorama.live.stoppedToast', { name: job.title }))
    } catch (caught) {
      toast(errorMessage(caught))
    } finally {
      removeBusyJob(job.id)
    }
  }

  const handleResumeJob = async (job: PanoramaLiveJob) => {
    if (!job.sessionId || !addBusyJob(job.id)) return
    try {
      await host('sessions.resumeInterrupted', { sessionId: job.sessionId })
    } catch (caught) {
      toast(errorMessage(caught))
    } finally {
      removeBusyJob(job.id)
    }
  }

  const handleOpenJob = (job: PanoramaLiveJob) => {
    if (job.kind === 'workflow' && job.taskId) {
      openTask(job.taskId)
      return
    }
    if (job.kind === 'routine') {
      if (job.sessionId) openSession(job.sessionId, job.projectPath)
      else openRoutine(job.targetId)
      return
    }
    if (job.kind === 'bot' && job.botId) {
      if (job.sessionId) openSession(job.sessionId, job.projectPath)
      else openBotChat(job.botId, botsById[job.botId]?.mainSessionId ?? null, null)
      return
    }
    if (job.sessionId) openSession(job.sessionId, job.projectPath)
  }

  const handleRunRoutineNow = async (routineId: string, name: string) => {
    if (!addRunningRoutine(routineId)) return
    try {
      await useRoutinesStore.getState().runNow(routineId)
      toast(t('workbench.panorama.routines.startedToast', { name }))
    } catch (caught) {
      toast(errorMessage(caught))
    } finally {
      removeRunningRoutine(routineId)
    }
  }

  const pendingReminders = useReminders('pending', hostFilter)

  if (loading) {
    return (
      <div className="k-ov-pano-scroll">
        <div className="k-ov-pano-inner" aria-busy="true">
          <div className="k-ov-pulse-grid">
            {Array.from({ length: 4 }).map((_, idx) => (
              <div
                key={idx}
                data-kettu-slot="overview-card"
                className="k-ov-surface-card p-3.5 flex flex-col gap-2"
              >
                <Skeleton className="h-3 w-20" />
                <Skeleton className="h-6 w-24" />
                <Skeleton className="h-3 w-36" />
              </div>
            ))}
          </div>
          <div
            data-kettu-slot="overview-card"
            className="k-ov-surface-card p-3.5 flex flex-col gap-3"
          >
            {Array.from({ length: 3 }).map((_, idx) => (
              <Skeleton key={idx} className="h-10 w-full" />
            ))}
          </div>
        </div>
      </div>
    )
  }

  const hasAnyDelivery = recentDeliveries.length > 0 || recentArtifacts.length > 0
  const showBots = enabledBots.length > 0
  const showRoutines = upcomingRoutines.length > 0
  const showReminders = pendingReminders.length > 0
  const bottomCount = [showBots, showRoutines, showReminders].filter(Boolean).length
  const showLive = () => liveSectionRef.current?.scrollIntoView({ behavior: 'smooth' })
  const reviewText =
    reviewCounts.total === 0
      ? t('workbench.panorama.pulse.reviewClear')
      : t('workbench.panorama.pulse.reviewBreakdown', {
          blocking: reviewCounts.blocking,
          delivery: reviewCounts.delivery,
          failure: reviewCounts.failure,
        })
  const hostsTitle = hostMetrics.multiHost
    ? t('workbench.panorama.pulse.hostsMulti')
    : t('workbench.panorama.pulse.hostsSingle')
  const hostsText =
    hostMetrics.offlineCount > 0
      ? t('workbench.panorama.pulse.hostsOffline', { count: hostMetrics.offlineCount })
      : t('workbench.panorama.pulse.loadReading')
  const quotaText = quota
    ? quota.reached
      ? `${t('workbench.panorama.pulse.quotaReached')}${t('separator')}${t('workbench.panorama.pulse.quotaGoUsage')}`
      : quota.resetShort
        ? `${t('workbench.panorama.pulse.quotaResets', { time: quota.resetShort })}${t('separator')}${t('workbench.panorama.pulse.quotaGoUsage')}`
        : t('workbench.panorama.pulse.quotaGoUsage')
    : `${t('workbench.panorama.pulse.quotaClear')}${t('separator')}${t('workbench.panorama.pulse.quotaGoUsage')}`

  return (
    <div className="k-ov-pano-scroll">
      <div className="k-ov-pano-inner">
        {/* 1. Top 4-Tile Pulse Strip */}
        <div className="k-ov-pulse-grid">
          {/* Card 1: Needs review */}
          <OverviewCard
            id="review"
            title={t('workbench.panorama.pulse.review')}
            value={String(reviewCounts.total)}
            unit={t('workbench.panorama.pulse.reviewUnit')}
            detail={reviewText}
            tone={reviewCounts.blocking > 0 ? 'waiting' : 'ok'}
            meters={NO_METERS}
            element={
              <button type="button" data-kettu-slot="overview-card" onClick={onGoToReview} />
            }
          >
            <button
              type="button"
              data-kettu-slot="overview-card"
              className="k-ov-pulse-card"
              onClick={onGoToReview}
            >
              <div className="k-ov-pulse-card__top">
                <span>{t('workbench.panorama.pulse.review')}</span>
                <span
                  className="k-ov-dot"
                  data-tone={reviewCounts.blocking > 0 ? 'waiting' : 'ok'}
                  aria-hidden="true"
                />
              </div>
              <div className="k-ov-pulse-card__val k-ov-num">
                <span>{reviewCounts.total}</span>
                <span className="k-ov-pulse-card__unit">
                  {t('workbench.panorama.pulse.reviewUnit')}
                </span>
              </div>
              <div className="k-ov-pulse-card__sub">{reviewText}</div>
            </button>
          </OverviewCard>

          {/* Card 2: Running in parallel */}
          <OverviewCard
            id="live"
            title={t('workbench.panorama.pulse.live')}
            value={String(liveJobs.length)}
            unit={t('workbench.panorama.pulse.liveUnit')}
            detail={liveBreakdownText}
            tone={liveJobs.length > 0 ? 'running' : 'muted'}
            meters={NO_METERS}
            element={<button type="button" data-kettu-slot="overview-card" onClick={showLive} />}
          >
            <button
              type="button"
              data-kettu-slot="overview-card"
              className="k-ov-pulse-card"
              onClick={showLive}
            >
              <div className="k-ov-pulse-card__top">
                <span>{t('workbench.panorama.pulse.live')}</span>
                {liveJobs.length > 0 && (
                  <span className="k-ov-dot" data-tone="running" aria-hidden="true" />
                )}
              </div>
              <div className="k-ov-pulse-card__val k-ov-num">
                <span>{liveJobs.length}</span>
                <span className="k-ov-pulse-card__unit">
                  {t('workbench.panorama.pulse.liveUnit')}
                </span>
              </div>
              <div className="k-ov-pulse-card__sub">{liveBreakdownText}</div>
            </button>
          </OverviewCard>

          {/* Card 3: Computers / Local Load (live via watchLoad) */}
          <OverviewCard
            id="computers"
            title={hostsTitle}
            value={
              hostMetrics.multiHost
                ? `${hostMetrics.onlineCount}/${hostMetrics.totalVisibleHosts}`
                : hostMetrics.peakCpu === null
                  ? '—'
                  : `${hostMetrics.peakCpu}%`
            }
            unit={
              hostMetrics.multiHost
                ? t('workbench.panorama.pulse.hostsOnline')
                : hostMetrics.peakCpu === null
                  ? null
                  : 'CPU'
            }
            percent={hostMetrics.multiHost ? null : hostMetrics.peakCpu}
            detail={hostsText}
            tone={hostMetrics.offlineCount > 0 ? 'waiting' : 'ok'}
            meters={
              hostMetrics.peakCpu === null || hostMetrics.peakMem === null
                ? NO_METERS
                : [
                    {
                      id: 'cpu',
                      label: t('workbench.panorama.pulse.cpuLabel', {
                        percent: hostMetrics.peakCpu,
                      }),
                      percent: hostMetrics.peakCpu,
                    },
                    {
                      id: 'memory',
                      label: t('workbench.panorama.pulse.memLabel', {
                        percent: hostMetrics.peakMem,
                      }),
                      percent: hostMetrics.peakMem,
                    },
                  ]
            }
            element={<div data-kettu-slot="overview-card" />}
          >
            <div
              data-kettu-slot="overview-card"
              className="k-ov-pulse-card k-ov-pulse-card--static"
            >
              <div className="k-ov-pulse-card__top">
                <span>{hostsTitle}</span>
                <span
                  className="k-ov-dot"
                  data-tone={hostMetrics.offlineCount > 0 ? 'waiting' : 'ok'}
                  aria-hidden="true"
                />
              </div>
              <div className="k-ov-pulse-card__val k-ov-num">
                {hostMetrics.multiHost ? (
                  <>
                    <span>
                      {hostMetrics.onlineCount}/{hostMetrics.totalVisibleHosts}
                    </span>
                    <span className="k-ov-pulse-card__unit">
                      {t('workbench.panorama.pulse.hostsOnline')}
                    </span>
                  </>
                ) : hostMetrics.peakCpu !== null ? (
                  <>
                    <span>{hostMetrics.peakCpu}%</span>
                    <span className="k-ov-pulse-card__unit">CPU</span>
                  </>
                ) : (
                  <span className="k-ov-pulse-card__unit">—</span>
                )}
              </div>
              {hostMetrics.peakCpu !== null && hostMetrics.peakMem !== null ? (
                <div className="k-ov-load-bars">
                  <div className="k-ov-load-bar-row">
                    <span className="k-ov-num">
                      {t('workbench.panorama.pulse.cpuLabel', { percent: hostMetrics.peakCpu })}
                    </span>
                    <Bar className="k-ov-mini-bar" value={hostMetrics.peakCpu} />
                    <span className="k-ov-num">
                      {t('workbench.panorama.pulse.memLabel', { percent: hostMetrics.peakMem })}
                    </span>
                  </div>
                </div>
              ) : (
                <div className="k-ov-pulse-card__sub">{hostsText}</div>
              )}
            </div>
          </OverviewCard>

          {/* Card 4: Plan Quota */}
          <OverviewCard
            id="limits"
            title={t('workbench.panorama.pulse.quota')}
            value={quota ? `${quota.percent}%` : '—'}
            unit={quota && `${quota.accountName} ${quota.windowLabel}`}
            percent={quota?.percent}
            detail={quotaText}
            tone={
              !quota
                ? 'muted'
                : quota.tone === 'ok'
                  ? 'ok'
                  : quota.tone === 'bad'
                    ? 'danger'
                    : 'waiting'
            }
            meters={NO_METERS}
            element={<button type="button" data-kettu-slot="overview-card" onClick={openUsage} />}
          >
            <button
              type="button"
              data-kettu-slot="overview-card"
              className="k-ov-pulse-card"
              onClick={openUsage}
            >
              <div className="k-ov-pulse-card__top">
                <span>{t('workbench.panorama.pulse.quota')}</span>
                {quota && (
                  <Ring
                    className="k-ov-quota-ring"
                    data-tone={quota.tone}
                    value={quota.percent / 100}
                    width={1.8}
                  />
                )}
              </div>
              <div className="k-ov-pulse-card__val k-ov-num">
                {quota ? (
                  <>
                    <span className="k-ov-quota-val" data-tone={quota.tone}>
                      {quota.percent}%
                    </span>
                    <span className="k-ov-pulse-card__unit truncate">
                      {quota.accountName} {quota.windowLabel}
                    </span>
                  </>
                ) : (
                  <span className="k-ov-pulse-card__unit">—</span>
                )}
              </div>
              <div className="k-ov-pulse-card__sub">{quotaText}</div>
            </button>
          </OverviewCard>
        </div>

        {/* 2. Live Work (direct flat list, collapses to 46px single line when empty) */}
        <section
          ref={liveSectionRef}
          className="k-ov-section"
          aria-label={t('workbench.panorama.live.title')}
        >
          <div className="k-ov-sec-head">
            <div className="k-ov-sec-head__left">
              <h2 className="k-ov-sec-title">{t('workbench.panorama.live.title')}</h2>
              <span className="k-ov-sec-meta k-ov-num">{liveJobs.length}</span>
            </div>
            {liveJobs.length > 0 && (
              <div className="k-ov-filter-bar" role="tablist">
                {(['all', 'workflow', 'bot', 'session', 'routine'] as const).map((key) => (
                  <button
                    key={key}
                    type="button"
                    role="tab"
                    aria-selected={jobFilter === key}
                    className="k-ov-filter-pill"
                    data-active={jobFilter === key || undefined}
                    onClick={() => setJobFilter(key)}
                  >
                    {t(`workbench.panorama.live.filters.${key}`)}
                  </button>
                ))}
              </div>
            )}
          </div>

          <div ref={glideLive} data-kettu-slot="overview-card" className="k-ov-surface-card">
            {filteredLiveJobs.length === 0 ? (
              <div className="k-ov-empty-inline">
                <span>
                  {liveJobs.length === 0
                    ? t('workbench.panorama.live.empty')
                    : t('workbench.panorama.live.emptyFiltered')}
                </span>
                <Button variant="outline" size="xs" onClick={() => openNewSession(null, null)}>
                  <Icon icon={PlusSignIcon} size={13} />
                  <span>{t('workbench.panorama.live.newSession')}</span>
                </Button>
              </div>
            ) : (
              filteredLiveJobs.map((job) => {
                const task = job.taskId ? tasksById[job.taskId] : undefined
                const bot = job.botId ? botsById[job.botId] : undefined
                const elapsedMs = Math.max(0, tickNow - job.startedAt)
                const remoteLabel = namesHosts && hostFilter === null ? hostName(job.hostId) : null
                const rowBusy = busyJobIds.has(job.id)
                const canCancelWorkflow =
                  job.kind === 'workflow' &&
                  job.canCancel &&
                  task !== undefined &&
                  task.archivedAt === null &&
                  task.status === 'running'

                const mark =
                  job.kind === 'workflow' && task ? (
                    <TaskRing task={task} size={20} />
                  ) : bot ? (
                    <BotAvatar
                      avatar={bot.avatar}
                      name={bot.name}
                      botId={bot.id}
                      size={20}
                      surface="sidebar"
                    />
                  ) : job.agentId ? (
                    <AgentMark agent={job.agentId} size={16} hostId={job.agentHostId} />
                  ) : (
                    <Icon icon={Clock01Icon} size={16} />
                  )
                const buttons: PartButton[] = [
                  ...(job.canResume
                    ? [
                        {
                          id: 'resume',
                          label: t('workbench.panorama.live.resume'),
                          run: () => void handleResumeJob(job),
                          main: true,
                          off: rowBusy,
                        },
                      ]
                    : job.kind === 'bot'
                      ? [
                          {
                            id: 'takeover',
                            label: t('workbench.panorama.live.takeover'),
                            run: () => handleOpenJob(job),
                            main: true,
                          },
                        ]
                      : canCancelWorkflow
                        ? [
                            {
                              id: 'cancel',
                              label: t('workbench.panorama.live.cancel'),
                              run: () => handleRequestCancelWorkflow(job),
                              danger: true,
                              off: rowBusy,
                            },
                          ]
                        : job.canStop
                          ? [
                              {
                                id: 'stop',
                                label: t('workbench.panorama.live.stop'),
                                run: () => void handleStopJob(job),
                                danger: true,
                                off: rowBusy,
                              },
                            ]
                          : []),
                  {
                    id: 'open',
                    label: t('workbench.panorama.live.open'),
                    run: () => handleOpenJob(job),
                  },
                ]

                return (
                  <OverviewRow
                    key={job.id}
                    place="live"
                    kind={job.kind}
                    title={job.title}
                    tone={job.state === 'needs-you' ? 'waiting' : 'running'}
                    project={job.projectLabel}
                    host={remoteLabel}
                    time={shortDuration(elapsedMs)}
                    badge={job.stepBadge}
                    busy={rowBusy}
                    buttons={buttons}
                    onOpen={() => handleOpenJob(job)}
                    mark={mark}
                    activity={<JobActivity job={job} />}
                  >
                    <div className="k-ov-live-row">
                      <div className="k-ov-live-row__icon">{mark}</div>

                      <div className="k-ov-live-row__body">
                        <div className="k-ov-live-row__top">
                          <span className="k-ov-live-row__name" title={job.title} dir="auto">
                            {job.title}
                          </span>
                          {job.stepBadge && (
                            <span className="k-ov-live-row__tag">{job.stepBadge}</span>
                          )}
                        </div>
                        <div className="k-ov-live-row__sub">
                          <span
                            className={
                              job.state === 'running' ? 'k-ov-shimmer' : 'k-ov-live-row__state'
                            }
                          >
                            <JobActivity job={job} />
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="truncate">{job.projectLabel}</span>
                          {remoteLabel && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>{remoteLabel}</span>
                            </>
                          )}
                        </div>
                      </div>

                      <div className="k-ov-live-row__right">
                        <span className="k-ov-live-row__elapsed k-ov-mono k-ov-num">
                          {shortDuration(elapsedMs)}
                        </span>
                        <div className="k-ov-live-row__ops">
                          {job.canResume ? (
                            <Button
                              variant="outline"
                              size="xs"
                              disabled={rowBusy}
                              onClick={() => void handleResumeJob(job)}
                            >
                              {t('workbench.panorama.live.resume')}
                            </Button>
                          ) : job.kind === 'bot' ? (
                            <Button variant="outline" size="xs" onClick={() => handleOpenJob(job)}>
                              {t('workbench.panorama.live.takeover')}
                            </Button>
                          ) : canCancelWorkflow ? (
                            <Button
                              variant="destructive-tint"
                              size="xs"
                              disabled={rowBusy}
                              aria-label={t('workbench.panorama.live.cancelWorkflowAria', {
                                name: job.title,
                              })}
                              onClick={() => handleRequestCancelWorkflow(job)}
                            >
                              {t('workbench.panorama.live.cancel')}
                            </Button>
                          ) : job.canStop ? (
                            <Button
                              variant="destructive-tint"
                              size="xs"
                              disabled={rowBusy}
                              onClick={() => void handleStopJob(job)}
                            >
                              {t('workbench.panorama.live.stop')}
                            </Button>
                          ) : null}
                          <Button variant="ghost" size="xs" onClick={() => handleOpenJob(job)}>
                            {t('workbench.panorama.live.open')}
                          </Button>
                        </div>
                      </div>
                    </div>
                  </OverviewRow>
                )
              })
            )}
          </div>
        </section>

        {/* 3. Recent Delivery Wall (last 24h, read-only, never creates unread badges) */}
        <section className="k-ov-section" aria-label={t('workbench.panorama.delivery.title')}>
          <div className="k-ov-sec-head">
            <div className="k-ov-sec-head__left">
              <h2 className="k-ov-sec-title">{t('workbench.panorama.delivery.title')}</h2>
              <span className="k-ov-sec-meta">{t('workbench.panorama.delivery.subtitle')}</span>
            </div>
            {recentArtifacts.length > 0 && (
              <Button variant="ghost" size="xs" onClick={() => openArtifacts()}>
                <span>{t('workbench.panorama.delivery.viewAllArtifacts')}</span>
                <Icon icon={ArrowRight01Icon} size={13} />
              </Button>
            )}
          </div>

          {!hasAnyDelivery ? (
            <div data-kettu-slot="overview-card" className="k-ov-surface-card">
              <div className="k-ov-empty-inline">
                <span>{t('workbench.panorama.delivery.empty')}</span>
              </div>
            </div>
          ) : (
            <div className="k-ov-delivery-grid">
              {/* Left column: PRs + Completed Tasks/Bot Deliveries */}
              <div
                ref={glideDeliveries}
                data-kettu-slot="overview-card"
                className="k-ov-surface-card"
              >
                {recentDeliveries.length === 0 ? (
                  <div className="k-ov-empty-inline">
                    <span>{t('workbench.panorama.delivery.emptyPr')}</span>
                  </div>
                ) : (
                  recentDeliveries.map((row) => {
                    const iconClass =
                      row.state === 'merged'
                        ? 'k-ov-pr-row__icon k-ov-pr-icon--merged'
                        : row.kind === 'pr' && row.state === 'draft'
                          ? 'k-ov-pr-row__icon k-ov-pr-icon--draft'
                          : 'k-ov-pr-row__icon k-ov-pr-icon--open'
                    const iconEl =
                      row.state === 'merged' ? (
                        <Icon icon={GitMergeIcon} size={15} />
                      ) : row.kind === 'pr' ? (
                        <Icon icon={GitPullRequestIcon} size={15} />
                      ) : (
                        <Icon icon={CheckmarkCircle02Icon} size={15} />
                      )

                    const ciText =
                      row.ciState &&
                      (row.ciState === 'fail'
                        ? t('workbench.panorama.delivery.ciFailing')
                        : row.state === 'merged'
                          ? t('workbench.panorama.delivery.prMerged')
                          : row.state === 'draft'
                            ? t('workbench.panorama.delivery.prDraft')
                            : t('workbench.panorama.delivery.ciPassing'))

                    const inner = (
                      <>
                        <span className={iconClass} aria-hidden="true">
                          {iconEl}
                        </span>
                        <div className="k-ov-pr-row__main">
                          <div className="k-ov-pr-row__title" title={row.title} dir="auto">
                            {row.title}
                          </div>
                          <div className="k-ov-pr-row__meta">
                            <span className="k-ov-mono">
                              {row.repoLabel}
                              {row.numberLabel ? ` ${row.numberLabel}` : ''}
                            </span>
                            {row.statsLabel && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="k-ov-mono">{row.statsLabel}</span>
                              </>
                            )}
                            <span aria-hidden="true">·</span>
                            <span>{longAgo(row.at, now)}</span>
                          </div>
                        </div>
                        {row.ciState && (
                          <span
                            className="k-ov-pr-row__ci"
                            data-fail={row.ciState === 'fail' || undefined}
                          >
                            <span
                              className="k-ov-dot"
                              data-tone={
                                row.ciState === 'fail'
                                  ? 'danger'
                                  : row.state === 'draft'
                                    ? 'muted'
                                    : 'ok'
                              }
                              aria-hidden="true"
                            />
                            <span>{ciText}</span>
                          </span>
                        )}
                      </>
                    )

                    const openRow = () => {
                      if (row.taskId) openTask(row.taskId)
                      else if (row.botId) {
                        openBotChat(
                          row.botId,
                          botsById[row.botId]?.mainSessionId ?? row.sessionId ?? null,
                          null,
                        )
                      }
                    }
                    const deliveryRow = (kettu: ReactElement, element: ReactElement) => (
                      <OverviewRow
                        key={row.key}
                        place="delivery"
                        kind={row.kind === 'task' ? 'workflow' : row.kind}
                        title={row.title}
                        status={ciText}
                        tone={
                          row.ciState === 'fail' ? 'danger' : row.state === 'draft' ? 'muted' : 'ok'
                        }
                        project={row.repoLabel}
                        badge={row.numberLabel}
                        detail={row.statsLabel}
                        time={longAgo(row.at, now)}
                        mark={iconEl}
                        element={element}
                      >
                        {kettu}
                      </OverviewRow>
                    )

                    if (row.url) {
                      return deliveryRow(
                        <a
                          className="k-ov-pr-row"
                          {...sessionLinkProps(row.url, row.sessionId ?? null)}
                        >
                          {inner}
                        </a>,
                        <a {...sessionLinkProps(row.url, row.sessionId ?? null)} />,
                      )
                    }

                    return deliveryRow(
                      <button type="button" className="k-ov-pr-row" onClick={openRow}>
                        {inner}
                      </button>,
                      <button type="button" onClick={openRow} />,
                    )
                  })
                )}
              </div>

              {/* Right column: Recent Artifacts paper thumbnails */}
              <div data-kettu-slot="overview-card" className="k-ov-surface-card">
                {recentArtifacts.length === 0 ? (
                  <div className="k-ov-empty-inline">
                    <span>{t('workbench.panorama.delivery.emptyArtifacts')}</span>
                  </div>
                ) : (
                  <div className="k-ov-art-grid">
                    {recentArtifacts.map((art) => {
                      const kind: ArtifactKind = artifactKind(art)
                      const projectLabel = art.scratch
                        ? ts('project.noProject')
                        : basename(hostPath(art.project))
                      const modifiedAt = artifactModifiedAt(art)
                      return (
                        <ThemePart
                          key={art.id}
                          id="artifacts.card"
                          draw={() => {
                            const kindName = t(`workbench.panorama.delivery.kind.${kind}`)
                            return {
                              data: artifactData({
                                place: 'overview',
                                title: art.title,
                                kind,
                                kindName,
                                version: art.version,
                                versionText: `v${art.version}`,
                                facts: [kindName, `v${art.version}`],
                                time: modifiedAt !== null ? longAgo(modifiedAt, now) : null,
                                project: projectLabel,
                              }),
                              parts: {
                                check: null,
                                picture: null,
                                icon: (size) => <Glyph icon={KIND_ICON[kind]} size={size ?? 12} />,
                                agent: null,
                                changes: null,
                                dots: null,
                                menu: null,
                              },
                              root: {
                                render: <div {...opensOnPress(() => openArtifact(art.id))} />,
                              },
                            }
                          }}
                        >
                          <button
                            type="button"
                            className="k-ov-art-card"
                            title={art.title}
                            onClick={() => openArtifact(art.id)}
                          >
                            <div className="k-ov-art-thumb">
                              <div className="k-ov-art-thumb__top">
                                <span className="k-ov-kind-tag" data-kind={kind}>
                                  {t(`workbench.panorama.delivery.kind.${kind}`)}
                                </span>
                                <span className="k-ov-mono k-ov-art-thumb__ver">
                                  v{art.version}
                                </span>
                              </div>
                              <div className="k-ov-art-thumb__lines" aria-hidden="true">
                                <span className="k-ov-art-thumb__line k-ov-art-thumb__line--lg" />
                                <span className="k-ov-art-thumb__line k-ov-art-thumb__line--sm" />
                              </div>
                            </div>
                            <div className="k-ov-art-card__title" dir="auto">
                              {art.title}
                            </div>
                            <div className="k-ov-art-card__foot">
                              <span className="truncate">{projectLabel}</span>
                              {modifiedAt !== null && <span>{longAgo(modifiedAt, now)}</span>}
                            </div>
                          </button>
                        </ThemePart>
                      )
                    })}
                  </div>
                )}
              </div>
            </div>
          )}
        </section>

        {/* 4. Reminders ahead, Bots & Upcoming Routines (2-column footer; an empty one is hidden) */}
        {bottomCount > 0 && (
          <div
            className="k-ov-bottom-grid"
            data-single={bottomCount === 1 || undefined}
            data-three={bottomCount === 3 || undefined}
          >
            {showReminders && (
              <PendingReminders items={pendingReminders} now={now} hostFilter={hostFilter} />
            )}
            {showBots && (
              <section
                className="k-ov-section"
                aria-label={t('workbench.panorama.bots.title')}
                data-bots=""
              >
                <div className="k-ov-sec-head">
                  <div className="k-ov-sec-head__left">
                    <h2 className="k-ov-sec-title">{t('workbench.panorama.bots.title')}</h2>
                    <span className="k-ov-sec-meta">
                      {t('workbench.panorama.bots.enabledCount', { count: enabledBots.length })}
                    </span>
                  </div>
                </div>
                <div ref={glideBots} data-kettu-slot="overview-card" className="k-ov-surface-card">
                  {enabledBots.map((bot) => {
                    const open = () => openBotChat(bot.id, bot.mainSessionId, null)
                    const isBusy = bot.status === 'running' || bot.activeCount > 0
                    const isNeedsYou = bot.status === 'needs_you' || bot.needsYouCount > 0
                    const statusTone = isNeedsYou ? 'waiting' : isBusy ? 'running' : 'ok'
                    const statusLabel = isNeedsYou
                      ? t('workbench.panorama.bots.needsYou')
                      : isBusy
                        ? t('workbench.panorama.bots.busy')
                        : t('workbench.panorama.bots.idle')
                    const detailLine = isBusy
                      ? `${t('workbench.panorama.bots.activeJobs', { count: Math.max(1, bot.activeCount) })}${t('separator')}${t('workbench.panorama.bots.todayCount', { count: bot.todayCount })}`
                      : `${t('workbench.panorama.bots.standby')}${t('separator')}${t('workbench.panorama.bots.todayCount', { count: bot.todayCount })}`

                    return (
                      <OverviewRow
                        key={bot.id}
                        place="bots"
                        kind="bot"
                        title={bot.name}
                        status={statusLabel}
                        tone={statusTone}
                        detail={detailLine}
                        mark={
                          <BotAvatar
                            avatar={bot.avatar}
                            name={bot.name}
                            botId={bot.id}
                            size={28}
                            surface="sidebar"
                          />
                        }
                        element={<button type="button" onClick={open} />}
                      >
                        <button type="button" className="k-ov-bot-row" onClick={open}>
                          <div className="k-ov-bot-row__left">
                            <BotAvatar
                              avatar={bot.avatar}
                              name={bot.name}
                              botId={bot.id}
                              size={28}
                              surface="sidebar"
                            />
                            <div className="min-w-0">
                              <div className="k-ov-bot-row__name truncate" dir="auto">
                                {bot.name}
                              </div>
                              <div className="k-ov-bot-row__sub truncate">{detailLine}</div>
                            </div>
                          </div>
                          <span className="k-ov-bot-row__status">
                            <span className="k-ov-dot" data-tone={statusTone} aria-hidden="true" />
                            <span>{statusLabel}</span>
                          </span>
                        </button>
                      </OverviewRow>
                    )
                  })}
                </div>
              </section>
            )}

            {showRoutines && (
              <section className="k-ov-section" aria-label={t('workbench.panorama.routines.title')}>
                <div className="k-ov-sec-head">
                  <div className="k-ov-sec-head__left">
                    <h2 className="k-ov-sec-title">{t('workbench.panorama.routines.title')}</h2>
                    <span className="k-ov-sec-meta">
                      {t('workbench.panorama.routines.upcomingCount', {
                        count: upcomingRoutines.length,
                      })}
                    </span>
                  </div>
                  <Button variant="ghost" size="xs" onClick={() => openRoutines()}>
                    <span>{t('workbench.panorama.routines.manage')}</span>
                    <Icon icon={ArrowRight01Icon} size={13} />
                  </Button>
                </div>
                <div
                  ref={glideRoutines}
                  data-kettu-slot="overview-card"
                  className="k-ov-surface-card"
                >
                  {upcomingRoutines.map((rt) => {
                    const nextAt = rt.nextRunAt!
                    const countdownText = planResetShort(nextAt, now)
                    const projectLabel = rt.projectPath
                      ? basename(hostPath(rt.projectPath))
                      : ts('project.noProject')
                    const remoteLabel =
                      namesHosts && hostFilter === null ? hostName(routineHost(rt.id)) : null
                    const runningNow =
                      runningRoutineIds.has(rt.id) ||
                      Boolean(rt.activeRun && isActiveRun(rt.activeRun.status))

                    return (
                      <OverviewRow
                        key={rt.id}
                        place="routines"
                        kind="routine"
                        title={rt.name}
                        tone={runningNow ? 'running' : 'muted'}
                        time={clockTime(nextAt)}
                        detail={
                          countdownText &&
                          t('workbench.panorama.routines.inTime', { time: countdownText })
                        }
                        project={projectLabel}
                        host={remoteLabel}
                        busy={runningNow}
                        buttons={[
                          {
                            id: 'run',
                            label: t('workbench.panorama.routines.runNow'),
                            run: () => void handleRunRoutineNow(rt.id, rt.name),
                            main: true,
                            off: runningNow,
                          },
                        ]}
                        onOpen={() => openRoutine(rt.id)}
                        mark={<Icon icon={Clock01Icon} size={16} />}
                      >
                        <div className="k-ov-routine-row">
                          <button
                            type="button"
                            className="k-ov-routine-row__main"
                            onClick={() => openRoutine(rt.id)}
                          >
                            <div className="k-ov-routine-row__name truncate" dir="auto">
                              {rt.name}
                            </div>
                            <div className="k-ov-routine-row__meta truncate">
                              <span className="k-ov-mono">{clockTime(nextAt)}</span>
                              {countdownText && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span>
                                    {t('workbench.panorama.routines.inTime', {
                                      time: countdownText,
                                    })}
                                  </span>
                                </>
                              )}
                              <span aria-hidden="true">·</span>
                              <span className="truncate">{projectLabel}</span>
                              {remoteLabel && (
                                <>
                                  <span aria-hidden="true">·</span>
                                  <span>{remoteLabel}</span>
                                </>
                              )}
                            </div>
                          </button>
                          <Button
                            variant="outline"
                            size="xs"
                            className="k-ov-routine-row__run"
                            disabled={runningNow}
                            onClick={() => void handleRunRoutineNow(rt.id, rt.name)}
                          >
                            {t('workbench.panorama.routines.runNow')}
                          </Button>
                        </div>
                      </OverviewRow>
                    )
                  })}
                </div>
              </section>
            )}
          </div>
        )}

        <HostCardSlot slot="overview.card" hosts={shownHostIds} card="k-ov-surface-card" />
      </div>
      {cancelTargetTask && (
        <CancelTaskDialog
          task={cancelTargetTask}
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setCancelTaskId(null)
          }}
          onCancelStart={(task) => addBusyJob(`task:${task.id}`)}
          onCancelled={(task) =>
            toast(t('workbench.panorama.live.cancelledToast', { name: task.title }))
          }
          onCancelSettled={(task) => removeBusyJob(`task:${task.id}`)}
        />
      )}
    </div>
  )
}
