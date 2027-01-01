// The routines: their JSON file, the runs they record, and the lifecycle of each run.

import { randomBytes } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import type { PlanLimit, RoutineList, SessionSummary } from '@shared/agent-host'
import {
  decodeProviderModelChoice,
  moveProviderRefs,
  type ProviderMoved,
} from '@shared/agent-providers'
import { minGrantLevel } from '@shared/bot-grants'
import type { BotGrantLevel, BotSessionRef } from '@shared/bots'
import type { HostSyncRoutineItem } from '@shared/config-sync-bridge'
import { keepsFewerRuns, keptRunsOf, withKeptRuns } from '@shared/kept-runs'
import type { RoutineDelivery, RunDelivery } from '@shared/routine-delivery'
import type { WorkflowPermissionMode } from '@shared/permission-modes'
import type { Platform } from '@shared/platform'
import { nextRuns, systemTimeZone, validateSchedule } from '@shared/schedule'
import {
  DEFAULT_ROUTINE_REPORT_POLICY,
  effectiveRoutineReportPolicy,
  isRoutineReportPolicy,
  revisedAt,
  runSessionOf,
  RUNS_PAGE,
  WORKING_RUNS,
  type KeptRunSessions,
  type PermissionScope,
  type Routine,
  type RoutineChanges,
  type RoutineDraft,
  type RoutineHold,
  type RoutineRef,
  type RoutineReportPolicy,
  type RoutineRun,
  type RoutineView,
  type RoutinesProblem,
  type RunPage,
  type RunStatus,
  type RunView,
  type Schedule,
} from '@shared/routines'
import { heldRoutine, joinedHold, routineHoldOf, runLevelOf, withHold } from '@shared/routine-hold'
import { withoutWait, type RoutineWaitReason } from '@shared/routine-wait'
import { unattendedLimits, type LimitView } from '@shared/plan-limits'
import type { AgentId, ConfigOption } from '@shared/thread'
import { HostError } from '../errors'
import { t } from '../i18n'
import { pathKey } from '../paths'
import type { JsonFile, LogFn, RoutinesFile } from '../storage'
import type { ThreadStore } from '../threads/store'
import type { RoutineCallName, RoutineCalls, RoutineRunStats } from './calls'
import {
  clearRunsForDelete,
  clearUnseenForDisabledRoutines,
  deleteRoutineSessions,
  disableRoutineForDelete,
  haltPendingRunsForBot,
  haltPendingRunsForDelete,
} from './delete'
import { isDone, isWorking, messageOf, pauseView, routineName, schedulerRoutine } from './helpers'
import type { RoutineSessionHooks, RoutineSessions, RunTurnResult } from './hooks'
import { BoundRuns, type BoundState } from './bound-runs'
import { deliverRun } from './deliver'
import { OldRuns } from './old-runs'
import { deferredUnwrittenRun, OneTimeWaits, waitReasonOf } from './one-time-waits'
import { scheduleProblemMessage } from './schedule-problem'
import { isSyncedRoutineItem, syncedRoutine } from './sync-template'
import { pausedText } from './limit-text'
import { cutOutput, fullResult, resultLine } from './results'
import { askingModeForScope } from './scope'
import {
  LIMITS_FRESH_MS,
  RoutineScheduler,
  SYSTEM_CLOCK,
  type LimitPause,
  type PauseChange,
  type RoutineClock,
} from './scheduler'
import {
  evaluateRoutineTurnEnd,
  savedTurnRunEnd,
  settleWaitingRoutineRun,
  type SavedRoutineTurn,
  type SettledWaitingOutcome,
} from './subsessions'
import {
  armRunLimit,
  cancelTimedOutSession,
  cleanupLateSession,
  isSessionIdleOrGone,
  isTimedStatus,
  pauseRunWorking,
  runWithBotStartLock,
  settleStoppedAfterRecord,
  stopRunClock,
} from './time-limit'

export interface RoutineTimings {
  /** How long a minute of a run's time limit lasts; a minute, shortened by tests. */
  minuteMs: number
}

export const ROUTINE_TIMINGS: RoutineTimings = { minuteMs: 60_000 }

export interface RoutineEvents {
  /** A routine, its state or its next run changed. */
  changed(routine: RoutineView): void
  removed(routineId: string): void
  /** A run's status changed. */
  run(run: RoutineRun): void
  /** Whether any run is starting or running changed. */
  working(working: boolean): void
  attention(
    kind: 'routine-ended' | 'error' | 'permission',
    sessionId: string,
    title: string,
    body: string,
    /** All of what a run that ended says, for the plugin channels alone. */
    full?: string,
  ): void
  /** An agent's routines paused at a plan limit, announced once per pause. */
  paused(agentId: AgentId, title: string, body: string): void
}

/** What the routines need of the agents: their plan limits, their model menus and their names. */
export interface RoutineAgents {
  /** The plan limits the agent reported last. */
  limits(agentId: AgentId): readonly PlanLimit[]
  /** The agent's model option as its last session gave it, with its choices; undefined without one. */
  modelOption(agentId: AgentId): ConfigOption | undefined
  /** Reads the agent's plan limits again from its own report; nothing for an agent without one. */
  readLimits(agentId: AgentId): Promise<void>
  name(agentId: AgentId): string
  /** Whether the agent's official/native source is disabled (bypassing official plan limits). */
  isOfficialDisabled?(agentId: AgentId): boolean
  /** The agents the user added on this computer; none when omitted. */
  added?(): readonly { id: AgentId }[]
}

export interface RoutineBotBridge {
  /** Synchronously resolves effective agent and model for a Bot-bound routine (for scheduler/limits). */
  resolveAgent?(botId: string, routine: Routine): { agentId: AgentId; model: string | null } | null
  /** Prepares a routine run assigned to a Bot: checks pause, guardrails, inheritance & grants. */
  prepareRun(
    botId: string,
    routine: Routine,
    run: RoutineRun,
  ): Promise<
    | {
        ok: true
        scope: PermissionScope
        permissionMode?: WorkflowPermissionMode | null
        level?: BotGrantLevel
        prompt: string
        agentId?: AgentId
        options?: Record<string, string | boolean>
        model?: string | null
        effort?: string | null
        worktree?: boolean
        workspace?: boolean
        workspaceDir?: string
        registerProject?: boolean
        timeLimitMinutes?: number
        botTimeLimitMinutes?: number | null
        bot: BotSessionRef
      }
    | {
        ok: false
        reason: string
        skipReason?: RoutineRun['reason']
        /** Which of the Bot's limits it was, for `bot_limit`. */
        wait?: RoutineWaitReason
      }
  >
  /** Which of the Bot's limits on work keeps a run from starting now; null when none does. */
  limitOf?(botId: string): Promise<RoutineWaitReason | null>
  /** Records the started routine session inside the Bot's ledger so it appears under the Bot subtree. */
  recordRun(params: {
    botId: string
    routine: Routine
    run: RoutineRun
    sessionId: string
    projectPath: string
    scope: PermissionScope
    level?: BotGrantLevel
    agentId: AgentId
    model?: string | null
    effort?: string | null
    workspace?: boolean
    worktree?: boolean
    branch?: string | null
    bot: BotSessionRef
  }): Promise<void>
  /** Updates Bot ledger on completion and alerts owner's paired IM on failure or timeout. */
  notifyRunEnded(botId: string, routine: Routine, run: RoutineRun): Promise<void>
  /** Whether the Bot routine run still has open `report: true` child work. */
  hasOpenChildWork?(botId: string, runId: string): boolean
  /** Outcome derived from the Bot routine parent ledger or settled child work. */
  settledChildWorkOutcome?(botId: string, runId: string): SettledWaitingOutcome | null
  /** Sends all of a run's result to the chat the owner picked; resolves with what became of it. */
  deliverResult?(
    routine: Routine & { deliverTo: RoutineDelivery },
    run: RoutineRun,
    text: string,
  ): Promise<RunDelivery>
}

export interface RoutinesDeps {
  /** Why no run may start now, as while a project's folder is changed; null when they may. */
  runsHeld?(): string | null
  userDataPath: string
  file: JsonFile<RoutinesFile>
  threads: ThreadStore | null
  sessions: RoutineSessions
  agents: RoutineAgents
  bots?: RoutineBotBridge
  log: LogFn
  events: RoutineEvents
  /** A project folder, canonical; rejects when it is missing. */
  resolveProject(path: string): Promise<string>
  /** 当前宿主机平台，用于额外可读文件夹按平台规则去重；未传时取 process.platform。 */
  platform?: Platform
  now?: () => number
  /** The scheduler's clock and timer; the system's by default, or a test's. */
  clock?: RoutineClock
  /** Host fallback IANA time zone for schedules without an explicit `timeZone`. */
  timeZone?: () => string
  timings?: Partial<RoutineTimings>
  /** Plan limit percentage display mode; defaults to `'used'` when omitted. */
  limitView?: () => LimitView
}

/** A run in flight: its record, the clock of its time limit, and how it is being stopped. */
interface LiveRun {
  run: RoutineRun
  /** The turn that asked for this run alone, when it was not the owner's own. */
  hold: RoutineHold | null
  /** Snapshot of the schedule that spawned this run, for one-off completion matching. */
  schedule?: Schedule
  /** Routine schedule generation when this run launched. */
  scheduleGeneration?: number
  /** The time of the run its one-time routine owed at the launch, which this one takes over. */
  owed: number | null
  /** It took that run over, so the routine is done once it ends. */
  tookOwed?: boolean
  /** Which limit of its Bot kept it from starting. */
  botLimit?: RoutineWaitReason
  /** Aborted when the run is cancelled, timed out, or discarded before its first prompt runs. */
  abort?: AbortController
  /** Optional stricter Bot guardrail time limit (minutes) applied alongside the routine's limit. */
  botTimeLimitMinutes?: number | null
  /** Pending Bot ledger metadata captured before createRun so sessionCreated can record immediately. */
  botRecordPending?: {
    botId: string
    routine: Routine
    projectPath: string
    scope: PermissionScope
    level?: BotGrantLevel
    agentId: AgentId
    model: string | null
    effort: string | null
    workspace: boolean
    worktree: boolean
    bot: BotSessionRef
  }
  /** Promise for an in-flight or completed early recordRun call. */
  botRecordPromise?: Promise<void>
  /** Releases this run's per-Bot start lock early if startup times out or tears down. */
  releaseBotStartLock?: () => void
  /** Set when the run timed out while still in `starting`, so a late session is removed. */
  timedOutWhileStarting?: boolean
  /** True after a turn ended while `report: true` child sessions remain active. */
  waitingChildren?: boolean
  /** Accumulated turn data from prior turns while waiting for child sessions to finish. */
  lastTurn?: SavedRoutineTurn | null
  /** Set for a run of a routine bound to an existing session, which it sends its prompt into. */
  bound?: BoundState
  workingSince: number | null
  timer: ReturnType<typeof setTimeout> | null
  intent: 'timed_out' | 'cancelled' | null
}

type RunEnd = {
  reason?: RoutineRun['reason']
  stopReason?: RoutineRun['stopReason']
  error?: RoutineRun['error']
  output?: string | null
  usage?: RoutineRun['usage']
  changedFiles?: string[]
}

export class RoutinesManager {
  private readonly routines = new Map<string, Routine>()
  /** The runs that are queued, starting, running or waiting. */
  private readonly runs = new Map<string, LiveRun>()
  private readonly bySession = new Map<string, string>()
  private readonly queued: string[] = []
  private readonly lastViews = new Map<string, string>()
  /** The latest skipped run of each routine, while skips stay consecutive. */
  private readonly lastSkips = new Map<string, RoutineRun>()
  /** When the routines last read each agent's plan limits, whatever the reading found. */
  private readonly limitsRead = new Map<AgentId, number>()
  private readonly reading = new Map<AgentId, Promise<void>>()
  private readonly writes = new Set<Promise<unknown>>()
  private readonly deleting = new Map<string, Promise<void>>()
  /** Monotonic schedule generation per routine, incremented whenever its trigger changes. */
  private readonly scheduleGenerations = new Map<string, number>()
  /** Serializes prepareRun -> createRun -> recordRun per Bot so maxConcurrent cannot race. */
  private readonly botStartLocks = new Map<string, Promise<void>>()
  private readonly clock: RoutineClock
  private readonly scheduler: RoutineScheduler
  private readonly oldRuns: OldRuns
  private readonly waits: OneTimeWaits
  private readonly bound: BoundRuns<LiveRun>
  private readonly now: () => number
  private readonly platform: Platform
  private readonly timings: RoutineTimings
  private problem: RoutinesProblem | null = null
  private loaded = false
  private loading: Promise<void> | null = null
  private stopped = false
  private working = false

  constructor(private readonly deps: RoutinesDeps) {
    this.clock = deps.clock ?? { ...SYSTEM_CLOCK, now: deps.now ?? SYSTEM_CLOCK.now }
    this.now = () => this.clock.now()
    this.platform = deps.platform ?? (process.platform as Platform)
    this.timings = { ...ROUTINE_TIMINGS, ...deps.timings }
    this.oldRuns = new OldRuns({
      sessions: deps.sessions,
      runs: (routineId) => this.call('beyond', { routineId, keep: 0 }),
      kept: (routineId) => {
        const routine = this.stopped ? undefined : this.routines.get(routineId)
        return routine && !this.deleting.has(routineId) ? keptRunsOf(routine) : null
      },
      clear: async (sessionId) => void (await this.call('clearSession', { sessionId })),
      bound: (sessionId) => this.isBound(sessionId),
      failed: (routineId, error) => {
        const name = this.routines.get(routineId)?.name ?? routineId
        deps.log('warn', `Could not remove old sessions of ${name}: ${messageOf(error)}`)
      },
    })
    this.scheduler = new RoutineScheduler({
      clock: this.clock,
      timeZone: () => this.timeZone(),
      // A routine being deleted has no times due; if the delete fails, they come due after it.
      routines: () =>
        [...this.routines.values()]
          .filter((routine) => !this.deleting.has(routine.id))
          .map((routine) =>
            schedulerRoutine(routine, this.agentOf(routine), this.modelOf(routine)),
          ),
      due: (routineId, at, trigger, count) => this.scheduled(routineId, at, trigger, count),
      accounted: (routineId, at) => this.account(routineId, at),
      holding: (agentId, model, now) => this.holding(agentId, model, now),
      paused: (agentId, model, pause, change) => this.pauseChanged(agentId, model, pause, change),
      evaluated: () => this.waits.review(),
    })
    this.waits = new OneTimeWaits({
      routines: () => [...this.routines.values()].filter(({ id }) => !this.deleting.has(id)),
      held: () => this.stopped || (this.deps.runsHeld?.() ?? null) !== null,
      active: (routineId) => this.activeOf(routineId),
      botStarting: (botId) =>
        [...this.runs.values()].some(
          ({ run }) =>
            (run.status === 'queued' || run.status === 'starting') &&
            this.routines.get(run.routineId)?.botId === botId,
        ),
      limited: (routine) => this.held(routine),
      readLimits: (routine) => this.readStaleLimits(this.agentOf(routine), this.modelOf(routine)),
      botLimit: async (botId) => (await this.deps.bots?.limitOf?.(botId)) ?? null,
      store: (routine) => {
        this.routines.set(routine.id, routine)
        this.save()
        void this.publish(routine.id)
      },
      flushWritten: () =>
        this.deps.file.readOnly ? Promise.resolve(false) : this.deps.file.flushWritten(),
      start: (routine, wait) => void this.launch(routine, 'catch-up', wait.at, 1),
    })
    this.bound = new BoundRuns<LiveRun>({
      runs: this.runs,
      routine: (id) => (this.isPresent(id) ? this.routines.get(id) : undefined),
      routines: () => this.routines.values(),
      sessions: deps.sessions,
      now: this.now,
      log: deps.log,
      changed: (live) => {
        this.persist(live.run)
        this.emit(live.run)
        void this.publish(live.run.routineId)
        this.setWorking()
      },
      resumeClock: (live) => this.resumeClock(live),
      stopClock: (live) => this.stopClock(live),
      finish: (live, status, end) => this.finish(live, status, end),
      takeOwed: (live, routine, scheduled) => this.takeOwed(live, routine, scheduled),
      store: (routine) => {
        this.routines.set(routine.id, routine)
        this.save()
        void this.publish(routine.id)
        this.scheduler.refresh()
      },
      told: (agentId, title, body) => deps.events.paused(agentId, title, body),
    })
  }

  /** The hooks the sessions manager calls for a run's session. */
  readonly hooks: RoutineSessionHooks = {
    sessionCreated: (sessionId, routine) => this.sessionCreated(sessionId, routine),
    turnStarted: (sessionId) => this.turnStarted(sessionId),
    waiting: (sessionId, waiting, title) => this.setWaiting(sessionId, waiting, title),
    turnEnded: (sessionId, result) => this.turnEnded(sessionId, result),
    childWorkSettled: (sessionId) => this.settleWaitingRun(sessionId),
    sessionArchived: (sessionId) => this.sessionArchived(sessionId),
    isRunActive: (sessionId) => this.liveOfSession(sessionId) !== null,
    sessionGone: (sessionId) => this.sessionGone(sessionId),
    routineName: (routineId) => this.routines.get(routineId)?.name ?? null,
    boundTurnStarted: (runId, joined) => this.bound.turnStarted(runId, joined),
    boundTurnEnded: (runId, result) => this.bound.turnEnded(runId, result),
    boundTurnLeft: (runId, putBack) => this.bound.turnLeft(runId, putBack),
    boundDropped: (runId, why) => this.bound.dropped(runId, why),
    isBoundRunActive: (runId) => this.bound.isActive(runId),
    targetIdle: (sessionId) => this.bound.idle(sessionId),
    targetGone: (sessionId, reason) => this.bound.lose(sessionId, reason),
  }

  load(options?: { deferActiveReconcile?: boolean }): Promise<void> {
    if (this.loaded) return Promise.resolve()
    if (this.loading) return this.loading
    const loading = this.loadInner(options).finally(() => {
      if (this.loading === loading) this.loading = null
    })
    this.loading = loading
    return loading
  }

  private async loadInner(options?: { deferActiveReconcile?: boolean }): Promise<void> {
    const file = await this.deps.file.load()
    for (const routine of file.routines) this.routines.set(routine.id, routine)
    if (this.deps.file.status === 'corrupt') {
      this.problem = { reason: 'corrupt', backup: this.deps.file.backupPath }
    } else if (this.deps.file.status === 'newer') {
      this.problem = { reason: 'newer', backup: null }
    }
    if (!options?.deferActiveReconcile) await this.reconcileActiveRuns()
    this.loaded = true
    this.settleOnce()
  }

  async reconcileActiveRuns(): Promise<void> {
    const active = await this.call('active', undefined).catch(() => [])
    const now = this.now()
    for (const run of active) {
      this.persist({ ...run, status: 'interrupted', endedAt: now, seen: false })
    }
  }

  /**
   * A one-time routine whose time is accounted for is off, even if the host stopped mid-run,
   * unless it still owes that run.
   */
  private settleOnce(): void {
    let changed = false
    const timeZone = this.timeZone()
    for (const [routineId, routine] of this.routines) {
      if (!routine.enabled || routine.trigger.schedule.kind !== 'once' || routine.waiting) continue
      if (
        nextRuns(routine.trigger.schedule, routine.checkedThrough, { count: 1, timeZone }).length >
        0
      ) {
        continue
      }
      this.routines.set(routineId, { ...routine, enabled: false })
      changed = true
    }
    if (changed) this.save()
  }

  /** Starts the schedule timer, once the host and its sessions are loaded. */
  start(): void {
    this.scheduler.start()
  }

  /** The computer slept or woke; the timer starts over from the wall clock. */
  power(state: 'suspend' | 'resume'): void {
    this.scheduler.power(state)
    if (state === 'resume') {
      for (const live of this.runs.values()) {
        if (isTimedStatus(live.run.status) && live.intent === null) this.arm(live)
      }
    }
  }

  /**
   * The agent reported its status, its plan limits among it: a pause of its routines on one model
   * may begin, end or move.
   */
  limitsChanged(agentId: AgentId): void {
    this.scheduler.limitsChanged(agentId)
    // A reading restored from the last run is refreshed before it may pause anything.
    if (this.limitsStale(agentId)) return this.waits.review()
    const models = new Set<string | null>()
    for (const routine of this.routines.values()) {
      if (routine.enabled && this.agentOf(routine) === agentId) models.add(this.modelOf(routine))
    }
    for (const model of models) this.scheduler.check(agentId, model)
    this.waits.review()
  }

  async list(): Promise<RoutineList> {
    if (!this.loaded) await this.load()
    const routines = [...this.routines.values()].sort((a, b) => a.createdAt - b.createdAt)
    const views = await Promise.all(routines.map((routine) => this.viewOf(routine)))
    return { routines: views, problem: this.problem, timeZone: this.timeZone() }
  }

  /** Effective completion report policy for a routine, or null when the routine does not exist. */
  reportPolicyOf(routineId: string): RoutineReportPolicy | null {
    const routine = this.routines.get(routineId)
    return routine ? effectiveRoutineReportPolicy(routine.reportPolicy) : null
  }

  /** 导出当前全部定时任务的原始副本，供配置 E2EE 云同步按白名单脱敏。 */
  async listRawForSync(): Promise<Routine[]> {
    if (!this.loaded) await this.load()
    return [...this.routines.values()]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((routine) => structuredClone(routine))
  }

  /**
   * 应用来自云同步的定时任务模板：
   * - 新建时强制置 `enabled: false`（暂停态），绝不在新机自动激活重复触发；
   * - 已存在同 ID 时仅更新模板字段，完整保留本机当前 `enabled` 状态，绝不擅自把暂停项改为开启；
   * - 若 `projectName` 可匹配本机同名已打开项目则自动关联，否则留空待用户本机绑定。
   */
  async syncUpsertTemplate(
    item: HostSyncRoutineItem,
    options?: { resolveProjectByName?: (name: string) => string | null },
  ): Promise<{ status: 'created' | 'updated' | 'skipped'; warning?: string }> {
    if (!this.loaded) await this.load()
    if (!isSyncedRoutineItem(item)) {
      return {
        status: 'skipped',
        warning: `Skipped invalid synced routine template: ${String(item?.id)}`,
      }
    }
    let matchedProjectPath: string | null = null
    if (typeof item.projectName === 'string' && item.projectName.trim().length > 0) {
      const candidate = options?.resolveProjectByName?.(item.projectName.trim()) ?? null
      if (candidate) {
        matchedProjectPath = await this.deps.resolveProject(candidate).catch(() => null)
      }
    }
    const existing = this.routines.get(item.id)
    const { routine: next, triggerChanged } = syncedRoutine(item, existing, {
      projectPath: matchedProjectPath,
      now: this.now(),
      added: this.deps.agents.added?.() ?? [],
    })
    this.routines.set(item.id, next)
    if (triggerChanged) this.bumpScheduleGeneration(item.id)
    this.save()
    const view = await this.viewOf(next)
    this.lastViews.set(item.id, JSON.stringify(view))
    this.deps.events.changed(view)
    this.scheduler.refresh()
    return { status: existing ? 'updated' : 'created' }
  }

  /** Points the model choices of Routines at the new ids of a provider and its models. */
  async moveProvider({ fromId, toId, models }: ProviderMoved): Promise<void> {
    if (!this.loaded) await this.load()
    for (const routine of [...this.routines.values()]) {
      const next = moveProviderRefs(routine, fromId, toId, models)
      if (next === routine) continue
      this.routines.set(routine.id, next)
      this.save()
      const view = await this.viewOf(next)
      this.lastViews.set(routine.id, JSON.stringify(view))
      this.deps.events.changed(view)
    }
  }

  /** 安全移除远端同步删除的定时任务并刷新调度器（兼容无 threadDb 的隔离测试环境）。 */
  async syncDeleteTemplate(routineId: string): Promise<boolean> {
    if (!this.loaded) await this.load()
    if (!this.routines.has(routineId)) return false
    if (this.deps.threads) {
      await this.delete(routineId)
      return true
    }
    this.clearRunsOf(routineId)
    this.routines.delete(routineId)
    this.scheduleGenerations.delete(routineId)
    this.lastViews.delete(routineId)
    this.lastSkips.delete(routineId)
    this.save()
    this.setWorking()
    this.deps.events.removed(routineId)
    this.scheduler.refresh()
    this.startNext()
    return true
  }

  /** `by` is the turn that makes it, when it is not the owner's own; its runs go no further. */
  async create(draft: RoutineDraft, by: RoutineHold | null = null): Promise<RoutineView> {
    if (!this.loaded) await this.load()
    this.assertValidSchedule(draft.trigger.schedule, this.now())
    const {
      botId,
      inheritBotAgent,
      permissionMode,
      allowSubsessions,
      reportPolicy,
      readRoots: draftReadRoots,
      keepAllRunSessions,
      enabled: draftEnabled,
      targetSessionId,
      sendMode,
      ...rest
    } = draft
    const target = targetSessionId ? this.bound.checkTarget(targetSessionId, by, botId) : null
    const projectPath =
      draft.projectPath === null ? null : await this.deps.resolveProject(draft.projectPath)
    const readRoots =
      draftReadRoots && draftReadRoots.length > 0 ? await this.resolveReadRoots(draftReadRoots) : []
    const now = this.now()
    this.assertValidSchedule(draft.trigger.schedule, now)
    const cleanBotId = typeof botId === 'string' && botId.length > 0 ? botId : null
    const made: Routine = {
      ...withKeptRuns(rest, keepAllRunSessions === true ? 'all' : draft.keptRunSessions),
      ...(readRoots.length > 0 ? { readRoots } : {}),
      ...(cleanBotId ? { botId: cleanBotId } : {}),
      ...(cleanBotId && inheritBotAgent === true ? { inheritBotAgent: true } : {}),
      ...(permissionMode ? { permissionMode } : {}),
      ...(allowSubsessions === true ? { allowSubsessions: true } : {}),
      ...(reportPolicy &&
      isRoutineReportPolicy(reportPolicy) &&
      reportPolicy !== DEFAULT_ROUTINE_REPORT_POLICY
        ? { reportPolicy }
        : {}),
      ...(target && targetSessionId
        ? {
            targetSessionId,
            agentId: target.agentId,
            ...(target.botId ? { targetBotId: target.botId } : {}),
            ...(sendMode === 'steer' ? { sendMode } : {}),
          }
        : {}),
      id: `r-${randomBytes(6).toString('hex')}`,
      name: routineName(draft.name, draft.prompt),
      projectPath,
      enabled: draftEnabled !== false,
      createdAt: now,
      updatedAt: now,
      checkedThrough: now,
    }
    // Only the owner's own pick sets it, whatever a draft holds.
    delete made.deliverTo
    delete made.waiting
    const routine = withHold(made, by)
    this.routines.set(routine.id, routine)
    this.save()
    const view = await this.viewOf(routine)
    this.lastViews.set(routine.id, JSON.stringify(view))
    this.deps.events.changed(view)
    this.scheduler.refresh()
    return view
  }

  /** The owner's pick of the chat the results go to, null for none. No other call sets it. */
  async setDelivery(routineId: string, to: RoutineDelivery | null): Promise<RoutineView> {
    if (!this.loaded) await this.load()
    const routine = this.presentOf(routineId)
    if (to && to.botId !== routine.botId) {
      throw new HostError('invalid_params', t('routines.chatGone'))
    }
    const next: Routine = { ...routine, updatedAt: revisedAt(routine, this.now()) }
    if (to) next.deliverTo = to
    else delete next.deliverTo
    this.routines.set(routineId, next)
    this.save()
    const view = await this.viewOf(next)
    this.lastViews.set(routineId, JSON.stringify(view))
    this.deps.events.changed(view)
    return view
  }

  /**
   * `by` is the turn of the session that changes it, null for the owner's own there. Without one
   * the owner saves it in Kettu, which makes it theirs again; turning it on or off does not.
   */
  async update(
    routineId: string,
    changes: RoutineChanges,
    by?: RoutineHold | null,
  ): Promise<RoutineView> {
    if (!this.loaded) await this.load()
    this.presentOf(routineId)
    if (changes.trigger !== undefined) {
      this.assertValidSchedule(changes.trigger.schedule, this.now())
    }
    const projectPath =
      changes.projectPath === undefined || changes.projectPath === null
        ? changes.projectPath
        : await this.deps.resolveProject(changes.projectPath)
    const readRoots =
      changes.readRoots === undefined
        ? undefined
        : changes.readRoots.length > 0
          ? await this.resolveReadRoots(changes.readRoots)
          : []
    // Read again after the wait, so a routine deleted meanwhile is not saved back.
    const routine = this.presentOf(routineId)
    const now = this.now()
    const saved = by === undefined && Object.keys(changes).some((key) => key !== 'enabled')
    let next = withHold(routine, saved ? null : joinedHold(routineHoldOf(routine), by ?? null))
    if (changes.name !== undefined) {
      next.name = routineName(changes.name, changes.prompt ?? routine.prompt)
    }
    if (changes.prompt !== undefined) next.prompt = changes.prompt
    if (changes.agentId !== undefined) next.agentId = changes.agentId
    if (projectPath !== undefined) next.projectPath = projectPath
    if (readRoots !== undefined) {
      if (readRoots.length > 0) next.readRoots = readRoots
      else delete next.readRoots
    }
    if (changes.botId !== undefined) {
      if (changes.botId === null || changes.botId === '') {
        delete next.botId
        delete next.inheritBotAgent
      } else {
        next.botId = changes.botId
      }
      // Another Bot has other chats. An agent's change leaves the owner's pick, which then sends none.
      if (by === undefined && next.botId !== routine.botId) delete next.deliverTo
    }
    if (changes.inheritBotAgent !== undefined) {
      if (changes.inheritBotAgent === true && next.botId) next.inheritBotAgent = true
      else delete next.inheritBotAgent
    }
    if (changes.options !== undefined) next.options = changes.options
    const triggerChanged =
      changes.trigger !== undefined &&
      JSON.stringify(changes.trigger) !== JSON.stringify(routine.trigger)
    if (changes.trigger !== undefined) {
      this.assertValidSchedule(changes.trigger.schedule, now)
      next.trigger = changes.trigger
    }
    if (changes.scope !== undefined) next.scope = changes.scope
    if (changes.permissionMode !== undefined) {
      if (changes.permissionMode === null) delete next.permissionMode
      else next.permissionMode = changes.permissionMode
    }
    if (changes.allowSubsessions !== undefined) {
      if (changes.allowSubsessions) next.allowSubsessions = true
      else delete next.allowSubsessions
    }
    if (changes.reportPolicy !== undefined) {
      if (
        !isRoutineReportPolicy(changes.reportPolicy) ||
        changes.reportPolicy === DEFAULT_ROUTINE_REPORT_POLICY
      ) {
        delete next.reportPolicy
      } else {
        next.reportPolicy = changes.reportPolicy
      }
    }
    if (changes.timeLimitMinutes !== undefined) next.timeLimitMinutes = changes.timeLimitMinutes
    this.bound.applyChanges(next, routine, changes, by)
    if (changes.keptRunSessions !== undefined || changes.keepAllRunSessions !== undefined) {
      const kept = changes.keptRunSessions ?? next.keptRunSessions
      next = withKeptRuns(next, changes.keepAllRunSessions === true ? 'all' : kept)
    }
    const turnedOn = changes.enabled === true && !routine.enabled
    const turnedOff = changes.enabled === false && routine.enabled
    if (changes.enabled !== undefined) next.enabled = changes.enabled
    if (turnedOn && next.trigger.schedule.kind === 'once') {
      this.assertValidSchedule(next.trigger.schedule, now)
    }
    // Turning on or changing the schedule never catches up the time it was off or different.
    if (turnedOn || changes.trigger !== undefined) next.checkedThrough = now
    // A new time takes the place of a run it still owed, and turning it off gives that run up.
    if (changes.trigger !== undefined || !next.enabled) next = withoutWait(next)
    if (triggerChanged) this.bumpScheduleGeneration(routineId)
    next.updatedAt = revisedAt(routine, now)
    this.routines.set(routineId, next)
    this.save()
    if (changes.timeLimitMinutes !== undefined) {
      for (const live of this.runs.values()) {
        if (
          live.run.routineId === routineId &&
          isTimedStatus(live.run.status) &&
          live.intent === null
        ) {
          this.arm(live)
        }
      }
    }
    if (keepsFewerRuns(keptRunsOf(next), keptRunsOf(routine))) void this.trim(routineId)
    if (turnedOff) await this.clearUnseen([routineId])
    const view = await this.viewOf(next)
    // Deleted while it was counted: its removal is sent, and the view would bring it back.
    this.presentOf(routineId)
    this.lastViews.set(routineId, JSON.stringify(view))
    this.deps.events.changed(view)
    this.scheduler.refresh()
    return view
  }

  /**
   * Turns off every routine bound to `botId`, refreshes the scheduler so its timers stop,
   * cancels any queued or pre-session starting runs for those routines before they can hit a
   * missing Bot, and flushes the disabled state to disk.
   */
  async disableForBot(botId: string): Promise<void> {
    if (!this.loaded) await this.load()
    const now = this.now()
    const disabledIds: string[] = []
    const boundIds = new Set<string>()
    for (const routine of this.routines.values()) {
      if (routine.botId !== botId || this.deleting.has(routine.id)) continue
      boundIds.add(routine.id)
      if (!routine.enabled) continue
      const next: Routine = {
        ...withoutWait(routine),
        enabled: false,
        updatedAt: revisedAt(routine, now),
      }
      this.routines.set(routine.id, next)
      disabledIds.push(routine.id)
    }
    if (disabledIds.length > 0) {
      this.save()
      this.scheduler.refresh()
    }
    const queuedToCancel = haltPendingRunsForBot(this.runs, boundIds, {
      dequeue: (runId) => this.dequeue(runId),
      stopClock: (live) => this.stopClock(live),
    })
    for (const live of queuedToCancel) {
      this.finish(live, 'cancelled', {})
    }
    if (disabledIds.length > 0) {
      await this.clearUnseen(disabledIds)
      await this.deps.file.flush()
      await Promise.allSettled(disabledIds.map((id) => this.publish(id)))
    }
  }

  async delete(routineId: string): Promise<void> {
    if (!this.loaded) await this.load()
    const inFlight = this.deleting.get(routineId)
    if (inFlight) return inFlight
    const routine = this.routineOf(routineId)
    let succeeded = false
    const deleting = Promise.resolve()
      .then(async () => {
        await this.deleteInner(routineId)
        succeeded = true
      })
      .finally(() => {
        if (this.deleting.get(routineId) === deleting) this.deleting.delete(routineId)
        if (!succeeded && this.routines.has(routineId)) {
          this.scheduler.refresh()
          void this.publish(routineId)
        }
      })
    this.deleting.set(routineId, deleting)
    const disabled = disableRoutineForDelete(routine, this.now())
    if (disabled) {
      this.routines.set(routineId, disabled)
      this.save()
    }
    this.scheduler.refresh()
    haltPendingRunsForDelete(this.runs, routineId, {
      dequeue: (id) => this.dequeue(id),
      stopClock: (live) => this.stopClock(live),
    })
    this.setWorking()
    return deleting
  }

  private async deleteInner(routineId: string): Promise<void> {
    await deleteRoutineSessions({
      readPage: (before, limit) => this.call('page', { routineId, before, limit }),
      liveSessionIds: () =>
        [...this.runs.values()].flatMap((live) =>
          live.run.routineId === routineId && live.run.sessionId ? [live.run.sessionId] : [],
        ),
      sessions: this.deps.sessions,
      bound: (sessionId) => this.isBound(sessionId),
      onError: (error) => {
        this.deps.log('warn', `Could not delete the session of a run: ${messageOf(error)}`)
      },
    })
    await this.call('remove', { routineId })
    this.clearRunsOf(routineId)
    this.routines.delete(routineId)
    this.scheduleGenerations.delete(routineId)
    this.lastViews.delete(routineId)
    this.lastSkips.delete(routineId)
    this.save()
    this.setWorking()
    this.deps.events.removed(routineId)
    this.scheduler.refresh()
    this.startNext()
  }

  private clearRunsOf(routineId: string): void {
    clearRunsForDelete(this.runs, this.bySession, this.queued, routineId, (live) =>
      this.stopClock(live),
    )
  }

  /** The runs that have not ended, with their routines' names. */
  activeRuns(): { runId: string; name: string; sessionId: string | null }[] {
    return [...this.runs.values()].map(({ run }) => ({
      runId: run.id,
      name: this.routines.get(run.routineId)?.name ?? '',
      sessionId: run.sessionId,
    }))
  }

  async runNow(routineId: string, by: RoutineHold | null = null): Promise<RoutineRun> {
    const held = this.deps.runsHeld?.() ?? null
    if (held !== null) throw new HostError('busy', held)
    if (!this.loaded) await this.load()
    const routine = this.presentOf(routineId)
    if (this.activeOf(routineId)) throw new HostError('busy', t('routines.busy'))
    if (this.stopped) throw new HostError('busy', t('routines.stopping'))
    const run = this.launch(routine, 'manual', null, 1, by)
    this.deps.log('info', `Run ${run.id} of ${routine.name}: ${run.status}`)
    return { ...run }
  }

  async cancelRun(runId: string): Promise<void> {
    const live = this.runs.get(runId)
    if (!live) throw new HostError('not_found', t('routines.noRun'))
    if (live.run.status === 'queued') {
      this.dequeue(runId)
      this.finish(live, 'cancelled', {})
      return
    }
    if (live.bound) return this.bound.cancel(live, 'cancelled')
    const intent = live.intent ?? 'cancelled'
    live.intent = intent
    live.abort?.abort()
    this.stopClock(live)
    const sessionId = live.run.sessionId
    if (!sessionId) return // The start aborts and settles cleanly once its pending step finishes.
    await this.deps.sessions.cancel(sessionId).catch((error: unknown) => {
      this.deps.log('warn', `Could not stop the run's turn: ${messageOf(error)}`)
      this.finish(live, intent, {})
    })
    this.finishIfSessionIdle(live, sessionId, intent)
  }

  async runsOf(routineId: string, before?: number): Promise<RunPage> {
    this.routineOf(routineId)
    const page = await this.call('page', { routineId, before: before ?? null, limit: RUNS_PAGE })
    const runs: RunView[] = page.runs.map((run) => ({
      ...run,
      session: run.sessionId ? this.deps.sessions.summary(run.sessionId) : null,
    }))
    return { runs, older: page.older }
  }

  /** Counts the routine's ended runs as seen, or only the run of the session when one is named. */
  async markSeen(routineId: string, sessionId?: string): Promise<void> {
    this.routineOf(routineId)
    const runs = await this.call('markSeen', { routineId, ...(sessionId ? { sessionId } : {}) })
    if (sessionId) for (const run of runs) this.emit(run)
    if (!sessionId || runs.length > 0) void this.publish(routineId)
  }

  /**
   * A scheduled time came due: run it, or record it skipped while the routine still works or
   * its agent is near a plan limit. A one-time routine then owes that run.
   */
  private scheduled(
    routineId: string,
    at: number,
    trigger: 'schedule' | 'catch-up',
    count: number,
  ): void {
    const routine = this.routines.get(routineId)
    if (!routine || !routine.enabled || this.stopped || this.deleting.has(routineId)) return
    const reason = this.activeOf(routineId) ? 'overlap' : this.held(routine) ? 'plan_limit' : null
    if (reason) {
      if (reason === 'overlap') this.bound.nudge(routineId)
      this.skip(routine, at, count, reason)
      if (routine.trigger.schedule.kind === 'once') this.waits.hold(routine, at, reason)
      return
    }
    const run = this.launch(routine, trigger, at, count)
    this.deps.log('info', `Run ${run.id} of ${routine.name}: ${run.status} (${trigger})`)
  }

  /**
   * Whether the routine's scheduled runs wait for a plan limit: while its agent's routines on its
   * model are paused, or when the latest limits, read recently enough, find a window near that
   * holds its model back and so pause them.
   */
  private held(routine: Routine): boolean {
    const agentId = this.agentOf(routine)
    const model = this.modelOf(routine)
    if (this.bypassesOfficialLimits(agentId, model)) return false
    if (this.scheduler.pauseOf(agentId, model)) return true
    return !this.limitsStale(agentId) && this.scheduler.check(agentId, model) !== null
  }

  /** Whether this routine bypasses official plan-limit checks (third-party Model API or officialDisabled). */
  private bypassesOfficialLimits(agentId: AgentId, model: string | null): boolean {
    if (this.deps.agents.isOfficialDisabled?.(agentId) === true) return true
    return model !== null && decodeProviderModelChoice(model) !== null
  }

  /** Effective agent a routine runs on (resolving dynamic Bot inheritance when bound). */
  private agentOf(routine: Routine): AgentId {
    const target = routine.targetSessionId && this.deps.sessions.target?.(routine.targetSessionId)
    if (target) return target.agentId
    if (routine.botId && this.deps.bots?.resolveAgent) {
      const resolved = this.deps.bots.resolveAgent(routine.botId, routine)
      if (resolved) return resolved.agentId
    }
    return routine.agentId
  }

  /** The model a routine runs on: its own model option (or inherited Bot model), else the agent's; null when unknown. */
  private modelOf(routine: Routine): string | null {
    const agentId = this.agentOf(routine)
    const option = this.deps.agents.modelOption(agentId)
    // A bound run takes the model its session has, else the agent's last menu tells it best.
    if (routine.targetSessionId) {
      const target = this.deps.sessions.target?.(routine.targetSessionId)
      return target?.model ?? (typeof option?.value === 'string' ? option.value : null)
    }
    if (routine.botId && this.deps.bots?.resolveAgent) {
      const resolved = this.deps.bots.resolveAgent(routine.botId, routine)
      if (resolved?.model) return resolved.model
      if (resolved && routine.inheritBotAgent) {
        return typeof option?.value === 'string' ? option.value : null
      }
    }
    const own =
      (option ? routine.options.find((o) => o.id === option.id)?.value : undefined) ??
      routine.options.find((o) => o.id === 'model')?.value ??
      routine.options.find(
        (o) => typeof o.value === 'string' && decodeProviderModelChoice(o.value) !== null,
      )?.value ??
      option?.value
    return typeof own === 'string' ? own : null
  }

  /** The agent's plan limits that hold back `model` now. */
  private holding(agentId: AgentId, model: string | null, now: number): readonly PlanLimit[] {
    if (this.bypassesOfficialLimits(agentId, model)) return []
    const { agents } = this.deps
    return unattendedLimits(agents.limits(agentId), agents.modelOption(agentId), model, now)
  }

  /** Reads the plan limits again unless they were just read or do not matter to `model`. */
  private async readStaleLimits(agentId: AgentId, model: string | null): Promise<void> {
    if (this.bypassesOfficialLimits(agentId, model) || !this.limitsStale(agentId)) return
    await this.readLimits(agentId)
  }

  /** Whether the agent's limits were last read longer ago than a scheduled run trusts. */
  private limitsStale(agentId: AgentId): boolean {
    let read = this.limitsRead.get(agentId) ?? 0
    for (const limit of this.deps.agents.limits(agentId)) read = Math.max(read, limit.observedAt)
    return this.now() - read > LIMITS_FRESH_MS
  }

  /** Reads the agent's plan limits again, one reading at a time; a failure keeps the last ones. */
  private readLimits(agentId: AgentId): Promise<void> {
    const current = this.reading.get(agentId)
    if (current) return current
    const reading = this.deps.agents
      .readLimits(agentId)
      .catch((error: unknown) => {
        const agent = this.deps.agents.name(agentId)
        this.deps.log('warn', `Could not read the plan limits of ${agent}: ${messageOf(error)}`)
      })
      .finally(() => {
        this.reading.delete(agentId)
        this.limitsRead.set(agentId, this.now())
      })
    this.reading.set(agentId, reading)
    return reading
  }

  private pauseChanged(
    agentId: AgentId,
    model: string | null,
    pause: LimitPause | null,
    change: PauseChange,
  ): void {
    const holds = (routine: Routine | undefined): boolean =>
      routine !== undefined && this.agentOf(routine) === agentId && this.modelOf(routine) === model
    if (change === 'began' && pause) {
      // Queued scheduled runs on the model would start near the limit too.
      for (const runId of [...this.queued]) {
        const live = this.runs.get(runId)
        if (!live || live.run.trigger === 'manual') continue
        if (holds(this.routines.get(live.run.routineId))) this.skipHeld(live)
      }
      // A window of every model pauses each model's routines; it is announced once.
      const told = this.scheduler
        .pausesOf(agentId)
        .some((other) => other !== pause && other.limit.window === pause.limit.window)
      if (!told) this.announce(pause)
    }
    // Its time is up: a fresh reading lifts it, or moves it to the window that still holds.
    if (change === 'time-up') void this.readLimits(agentId)
    if (change !== 'changed') {
      const agent = this.deps.agents.name(agentId) + (model === null ? '' : ` on ${model}`)
      this.deps.log(
        'info',
        pause
          ? `The routines of ${agent} are paused at its ${pause.limit.label} limit`
          : `The routines of ${agent} resumed`,
      )
    }
    for (const routine of this.routines.values()) {
      if (holds(routine)) void this.publish(routine.id)
    }
  }

  /** One notification per pause: the agent, the window, its usage or remaining share, and when it resets. */
  private announce({ agentId, limit }: LimitPause): void {
    const body = pausedText(limit, this.deps.limitView?.() ?? 'used', this.now())
    const title = t('routines.pausedTitle', { agent: this.deps.agents.name(agentId) })
    this.deps.events.paused(agentId, title, body)
  }

  /** The scheduler moved how far every scheduled time is accounted for. */
  private account(routineId: string, at: number): void {
    const routine = this.routines.get(routineId)
    if (!routine || at <= routine.checkedThrough) return
    this.routines.set(routineId, { ...routine, checkedThrough: at })
    this.save()
  }

  /** A one-time routine ran, so it turns off; its page shows it as done. */
  private finishOnce(routineId: string): void {
    const routine = this.routines.get(routineId)
    if (!routine || !routine.enabled || routine.trigger.schedule.kind !== 'once') return
    const next: Routine = {
      ...withoutWait(routine),
      enabled: false,
      updatedAt: revisedAt(routine, this.now()),
    }
    this.routines.set(routineId, next)
    this.save()
    void this.publish(routineId)
    this.scheduler.refresh()
  }

  /** Whether completing or skipping `live` should auto-disable `routine`'s current one-off schedule. */
  private shouldFinishOnce(routine: Routine, live: LiveRun): boolean {
    if (!routine.enabled || routine.trigger.schedule.kind !== 'once') return false
    if (live.run.trigger === 'manual' && !live.tookOwed) return false
    if (live.schedule !== undefined) {
      if (live.schedule.kind !== 'once') return false
      if (
        live.schedule.at !== routine.trigger.schedule.at ||
        live.schedule.timeZone !== routine.trigger.schedule.timeZone
      ) {
        return false
      }
    }
    if (
      live.scheduleGeneration !== undefined &&
      live.scheduleGeneration !== this.scheduleGenerationOf(routine.id)
    ) {
      return false
    }
    // Never disable a one-off whose scheduled occurrence is still ahead of `checkedThrough`.
    return (
      nextRuns(routine.trigger.schedule, routine.checkedThrough, {
        count: 1,
        timeZone: this.timeZone(),
      }).length === 0
    )
  }

  /** A one-time routine's run ended: the routine is done, or owes the run while that cannot start. */
  private settleRun(live: LiveRun, run: RoutineRun): void {
    const routine = this.routines.get(run.routineId)
    if (!routine || !this.shouldFinishOnce(routine, live)) return
    const reason = waitReasonOf(run, live.botLimit)
    if (reason) this.waits.hold(routine, run.scheduledFor ?? this.now(), reason)
    else this.finishOnce(run.routineId)
  }

  /** Consecutive due times skipped for one reason share one record, counted. */
  private skip(
    routine: Routine,
    at: number,
    count: number,
    reason: NonNullable<RoutineRun['reason']>,
  ): void {
    const existing = this.lastSkips.get(routine.id)
    if (existing?.reason === reason) {
      const run: RoutineRun = {
        ...existing,
        count: existing.count + count,
        endedAt: this.now(),
      }
      this.lastSkips.set(routine.id, run)
      this.persist(run)
      this.emit(run)
      void this.publish(routine.id)
      return
    }
    const run: RoutineRun = {
      id: `run-${randomBytes(6).toString('hex')}`,
      routineId: routine.id,
      trigger: 'schedule',
      scheduledFor: at,
      count,
      status: 'skipped',
      reason,
      sessionId: null,
      startedAt: null,
      endedAt: this.now(),
      workingMs: 0,
      stopReason: null,
      error: null,
      output: null,
      usage: null,
      changedFiles: [],
      seen: false,
    }
    this.lastSkips.set(routine.id, run)
    this.persist(run)
    this.emit(run)
    void this.publish(routine.id)
  }

  /** Starts a run for a routine, queued beyond the runs that may work at once. */
  private launch(
    routine: Routine,
    trigger: RoutineRun['trigger'],
    scheduledFor: number | null,
    count: number,
    hold: RoutineHold | null = null,
  ): RoutineRun {
    const working = this.workingCount()
    const bound = this.bound.stateOf(routine)
    const run: RoutineRun = {
      id: `run-${randomBytes(6).toString('hex')}`,
      routineId: routine.id,
      trigger,
      scheduledFor,
      count,
      // A bound run takes none of the slots: the session it goes into runs one turn at a time.
      status: !bound && working >= WORKING_RUNS ? 'queued' : 'starting',
      reason: null,
      sessionId: null,
      ...(bound ? { targetSessionId: bound.sessionId } : {}),
      startedAt: null,
      endedAt: null,
      workingMs: 0,
      stopReason: null,
      error: null,
      output: null,
      usage: null,
      changedFiles: [],
      seen: false,
    }
    const live: LiveRun = {
      run,
      hold,
      schedule: structuredClone(routine.trigger.schedule),
      scheduleGeneration: this.scheduleGenerationOf(routine.id),
      owed: routine.waiting?.at ?? null,
      abort: new AbortController(),
      ...(bound ? { bound } : {}),
      workingSince: null,
      timer: null,
      intent: null,
    }
    this.runs.set(run.id, live)
    // A real run breaks the run of skipped times.
    this.lastSkips.delete(routine.id)
    this.persist(run)
    this.emit(run)
    void this.publish(routine.id)
    if (run.status === 'queued') this.queued.push(run.id)
    else void this.begin(live)
    return run
  }

  private activeOf(routineId: string): boolean {
    for (const live of this.runs.values()) {
      if (live.run.routineId === routineId) return true
    }
    return false
  }

  /** A run's session was created: the run names it from now on. */
  private sessionCreated(sessionId: string, routine: RoutineRef): void {
    const live = this.runs.get(routine.runId)
    if (!live) return
    if (!this.isPresent(live.run.routineId)) {
      live.run.sessionId = sessionId
      return
    }
    this.bySession.set(sessionId, routine.runId)
    if (live.run.sessionId !== sessionId) {
      live.run.sessionId = sessionId
      this.persist(live.run)
      this.emit(live.run)
      void this.publish(live.run.routineId)
    }
    // Record Bot workspace routine runs as soon as the session exists so tool calls in the very
    // first turn (such as `start_session` from Bot workspace) find their BotRequest immediately.
    // Project worktree runs wait for `createRun` to return so the recorded ledger has the branch.
    if (live.botRecordPending?.workspace === true && !live.botRecordPromise && this.deps.bots) {
      const pending = live.botRecordPending
      live.botRecordPromise = this.deps.bots
        .recordRun({
          botId: pending.botId,
          routine: pending.routine,
          run: live.run,
          sessionId,
          projectPath: pending.projectPath,
          scope: pending.scope,
          ...(pending.level !== undefined ? { level: pending.level } : {}),
          agentId: pending.agentId,
          model: pending.model,
          effort: pending.effort,
          workspace: true,
          worktree: false,
          branch: null,
          bot: pending.bot,
        })
        .catch(() => {})
    }
  }

  private turnStarted(sessionId: string): void {
    const live = this.liveOfSession(sessionId)
    if (
      !live ||
      live.intent !== null ||
      live.run.status === 'waiting' ||
      this.deleting.has(live.run.routineId)
    ) {
      return
    }
    live.waitingChildren = false
    live.run.status = 'running'
    live.run.startedAt ??= this.now()
    this.resumeClock(live)
    this.persist(live.run)
    this.emit(live.run)
    void this.publish(live.run.routineId)
    this.setWorking()
  }

  private setWaiting(sessionId: string, waiting: boolean, title?: string): void {
    // A bound run waits on a permission request of the turn its prompt started.
    const live = this.liveOfSession(sessionId) ?? this.bound.owning(sessionId)
    if (!live || live.intent !== null || this.deleting.has(live.run.routineId)) return
    if (waiting) {
      if (live.run.status !== 'running' && live.run.status !== 'starting') return
      // 等待审批时仅暂停累计工作时长，保留并校准总超时计时器，避免无限挂起。
      this.pauseWorking(live)
      live.run.status = 'waiting'
      live.run.startedAt ??= this.now()
      this.arm(live)
      this.persist(live.run)
      this.emit(live.run)
      void this.publish(live.run.routineId)
      this.setWorking()
      if (live.run.sessionId) {
        this.deps.events.attention(
          'permission',
          live.run.sessionId,
          t('routines.needsApproval', { name: this.nameOf(live.run.routineId) }),
          title ?? t('attention.permission'),
        )
      }
      return
    }
    if (live.run.status !== 'waiting') return
    live.waitingChildren = false
    live.run.status = 'running'
    this.resumeClock(live)
    this.persist(live.run)
    this.emit(live.run)
    void this.publish(live.run.routineId)
    this.setWorking()
  }

  private hasOpenRoutineChildren(
    routine: Routine | undefined,
    live: LiveRun,
    sessionId: string,
    hint?: boolean,
  ): boolean {
    if (routine?.allowSubsessions !== true) return false
    return (
      hint === true ||
      (routine.botId != null &&
        this.deps.bots?.hasOpenChildWork?.(routine.botId, live.run.id) === true) ||
      this.deps.sessions.hasOpenChildSessions?.(sessionId) === true
    )
  }

  private turnEnded(sessionId: string, result: RunTurnResult): void {
    const live = this.liveOfSession(sessionId)
    if (!live || this.deleting.has(live.run.routineId)) return
    const routine = this.routines.get(live.run.routineId)
    const decision = evaluateRoutineTurnEnd({
      routine,
      intent: live.intent,
      previousTurn: live.lastTurn,
      result,
      hasOpenChildWork: this.hasOpenRoutineChildren(routine, live, sessionId, result.openChildWork),
    })
    if (decision.action === 'wait') {
      live.lastTurn = decision.merged
      live.waitingChildren = true
      this.pauseWorking(live)
      this.arm(live)
      return
    }
    live.waitingChildren = false
    this.finish(live, decision.status, decision.end)
  }

  /** Settles an idle run waiting on child work when a dropped report leaves no open children. */
  settleWaitingRun(sessionId: string): void {
    const live = this.liveOfSession(sessionId)
    if (!live || this.deleting.has(live.run.routineId)) return
    const routine = this.routines.get(live.run.routineId)
    const summary = this.deps.sessions.has(sessionId) ? this.deps.sessions.summary(sessionId) : null
    const settled = settleWaitingRoutineRun({
      waitingChildren: live.waitingChildren,
      intent: live.intent,
      sessionIdleOrGone: isSessionIdleOrGone(this.deps.sessions, sessionId),
      sessionArchived: summary?.archivedAt != null,
      sessionStatus: summary?.status ?? null,
      hasOpenChildWork: this.hasOpenRoutineChildren(routine, live, sessionId),
      childOutcome:
        routine?.botId != null
          ? (this.deps.bots?.settledChildWorkOutcome?.(routine.botId, live.run.id) ?? null)
          : null,
      lastTurn: live.lastTurn,
    })
    if (settled) this.finish(live, settled.status, settled.end)
  }

  private sessionArchived(sessionId: string): void {
    const live = this.liveOfSession(sessionId)
    if (!live || this.deleting.has(live.run.routineId)) return
    this.finish(live, live.intent ?? 'cancelled', savedTurnRunEnd(live.lastTurn))
  }

  private sessionGone(sessionId: string): void {
    const runId = this.bySession.get(sessionId)
    this.bySession.delete(sessionId)
    const live = runId ? this.runs.get(runId) : undefined
    if (live) {
      if (this.deleting.has(live.run.routineId)) {
        live.abort?.abort()
        this.stopClock(live)
        this.runs.delete(live.run.id)
      } else {
        // Its session went while the run was active: nothing is left to watch.
        live.run.sessionId = null
        this.finish(live, live.intent ?? 'interrupted', {})
      }
    }
    // Runs that already ended keep their records, without the session that went.
    void this.call('clearSession', { sessionId })
      .then((cleared) => {
        for (const run of cleared) {
          this.emit(run)
          void this.publish(run.routineId)
        }
      })
      .catch((error: unknown) => {
        this.deps.log('warn', `Could not clear the run's session: ${messageOf(error)}`)
      })
  }

  /** Marks every working run interrupted and flushes the records; the host is stopping. */
  async shutdown(): Promise<void> {
    this.stopped = true
    this.scheduler.stop()
    this.bound.stop()
    for (const live of this.runs.values()) {
      live.abort?.abort()
      live.releaseBotStartLock?.()
      this.stopClock(live)
      const next: RoutineRun = {
        ...live.run,
        status: 'interrupted',
        endedAt: this.now(),
        seen: false,
      }
      this.persist(next)
      this.emit(next)
    }
    this.runs.clear()
    this.bySession.clear()
    this.queued.length = 0
    this.deps.file.save({ version: 1, routines: [...this.routines.values()] })
    this.setWorking()
    await Promise.allSettled([...this.writes, this.deps.file.flush()])
  }

  private async begin(live: LiveRun): Promise<void> {
    if (!this.isPresent(live.run.routineId)) {
      this.discard(live)
      return
    }
    if (this.runs.get(live.run.id) !== live || this.stopped) return
    const own = this.routines.get(live.run.routineId)
    if (!own) return
    const hold = joinedHold(routineHoldOf(own), live.hold)
    const routine = heldRoutine(own, hold)
    // Run now starts outside a plan-limit pause, since the user asked for it.
    const scheduled = live.run.trigger !== 'manual'
    if (scheduled && this.held(routine)) {
      this.skipHeld(live)
      return
    }
    live.run.status = 'starting'
    live.run.startedAt = this.now()
    live.run.workingMs = 0
    this.persist(live.run)
    this.emit(live.run)
    void this.publish(routine.id)
    this.setWorking()
    this.arm(live)
    if (this.runs.get(live.run.id) !== live) return
    const routineAgent = this.agentOf(routine)
    const routineModel = this.modelOf(routine)
    if (
      scheduled &&
      !this.bypassesOfficialLimits(routineAgent, routineModel) &&
      this.limitsStale(routineAgent)
    ) {
      await this.readLimits(routineAgent)
      if (this.settleIfStoppedBeforeStart(live, routine.id)) return
      if (this.scheduler.check(routineAgent, routineModel)) {
        this.skipHeld(live)
        return
      }
    }
    if (live.bound) return this.bound.start(live, routine, scheduled)
    const startRun = async (): Promise<void> => {
      if (this.settleIfStoppedBeforeStart(live, routine.id)) return
      let summary: SessionSummary
      let effectiveScope = routine.scope
      let effectivePermissionMode: WorkflowPermissionMode | null = routine.botId
        ? null
        : (routine.permissionMode ?? null)
      let effectiveLevel: BotGrantLevel | undefined
      let effectivePrompt = routine.prompt
      let effectiveAgent = routineAgent
      let effectiveOptions: Record<string, string | boolean> = Object.fromEntries(
        routine.options.map((option) => [option.id, option.value]),
      )
      let effectiveModel: string | null = routineModel
      let effectiveEffort: string | null = null
      let botRef: BotSessionRef | null = null
      let botWorktree = false
      let botWorkspace = false
      let registerProject: boolean | undefined
      let folder: string
      try {
        if (routine.botId && this.deps.bots) {
          const prepared = await this.deps.bots.prepareRun(routine.botId, routine, live.run)
          if (this.settleIfStoppedBeforeStart(live, routine.id)) return
          if (!prepared.ok) {
            live.botLimit = prepared.wait
            this.deps.log('info', `Routine ${routine.name} skipped by Bot: ${prepared.reason}`)
            this.finish(live, 'skipped', {
              reason: prepared.skipReason ?? null,
              error: { message: prepared.reason },
            })
            return
          }
          effectiveScope = prepared.scope
          effectivePermissionMode = prepared.permissionMode ?? null
          effectiveLevel = prepared.level
          effectivePrompt = prepared.prompt
          botRef = prepared.bot
          botWorkspace = prepared.workspace ?? routine.projectPath === null
          botWorktree =
            prepared.worktree ??
            (!botWorkspace && routine.projectPath !== null && effectiveScope.level !== 'read')
          if (prepared.agentId) effectiveAgent = prepared.agentId
          if (prepared.options) effectiveOptions = prepared.options
          if (prepared.model !== undefined) effectiveModel = prepared.model
          if (prepared.effort !== undefined) effectiveEffort = prepared.effort
          if (prepared.registerProject === false) registerProject = false
          if (prepared.botTimeLimitMinutes !== undefined) {
            live.botTimeLimitMinutes = prepared.botTimeLimitMinutes
          } else if (prepared.timeLimitMinutes !== undefined) {
            live.botTimeLimitMinutes = prepared.timeLimitMinutes
          }
          this.arm(live)
          if (this.settleIfStoppedBeforeStart(live, routine.id)) return
          folder =
            prepared.workspaceDir ?? routine.projectPath ?? (await this.routineFolder(routine.id))
        } else {
          folder = routine.projectPath ?? (await this.routineFolder(routine.id))
        }
        if (this.settleIfStoppedBeforeStart(live, routine.id)) return
        if (routine.botId && this.deps.bots && botRef) {
          live.botRecordPending = {
            botId: routine.botId,
            routine,
            projectPath: folder,
            scope: effectiveScope,
            ...(effectiveLevel !== undefined ? { level: effectiveLevel } : {}),
            agentId: effectiveAgent,
            model: effectiveModel,
            effort: effectiveEffort,
            workspace: botWorkspace,
            worktree: botWorktree,
            bot: botRef,
          }
        }
        // Bot-assigned routines honor permissionMode only up to the Bot's verified target grant
        // ceiling (computed in prepareRun; fails closed to null without a Bot bridge) and never
        // bypass Bot grants via routine-level readRoots.
        const effectiveReadRoots = routine.botId ? [] : (routine.readRoots ?? [])
        if (!(await this.takeOwed(live, routine, scheduled))) return
        summary = await this.deps.sessions.createRun({
          agentId: effectiveAgent,
          projectPath: folder,
          options: effectiveOptions,
          prompt: effectivePrompt,
          routine: {
            routineId: routine.id,
            runId: live.run.id,
            trigger: live.run.trigger,
            scheduledFor: live.run.scheduledFor,
            ...(hold?.outside
              ? {
                  outside: minGrantLevel(
                    hold.level,
                    effectiveLevel ??
                      runLevelOf({
                        scope: effectiveScope,
                        permissionMode: effectivePermissionMode,
                      }),
                  ),
                }
              : {}),
          },
          ...(hold ? { startedOutside: true } : {}),
          scope: effectiveScope,
          ...(effectiveReadRoots.length > 0 ? { readRoots: effectiveReadRoots } : {}),
          mode: askingModeForScope(effectiveAgent, effectiveScope.level),
          ...(effectivePermissionMode ? { permissionMode: effectivePermissionMode } : {}),
          ...(routine.allowSubsessions === true ? { allowSubsessions: true } : {}),
          ...(registerProject === false ? { registerProject: false } : {}),
          ...(botRef
            ? {
                bot: botRef,
                // The prompt starts with a block for the agent, which no title may come from.
                title: routine.name,
                worktree: botWorktree,
                worktreeText: routine.name,
              }
            : {}),
          ...(live.abort ? { signal: live.abort.signal } : {}),
        })
      } catch (error) {
        if (!this.isPresent(routine.id)) {
          this.discard(live)
          return
        }
        if (this.runs.get(live.run.id) !== live || this.stopped) {
          const sid = live.run.sessionId
          if (live.timedOutWhileStarting && sid && !this.deps.sessions.has(sid)) {
            void this.call('clearSession', { sessionId: sid }).catch(() => {})
          }
          return
        }
        if (live.intent !== null) {
          if (live.run.sessionId && !this.deps.sessions.has(live.run.sessionId)) {
            live.run.sessionId = null
          }
          this.finish(live, live.intent, {})
          return
        }
        this.deps.log('warn', `The run of ${routine.name} could not start: ${messageOf(error)}`)
        this.finish(live, 'failed', { error: { message: messageOf(error) } })
        return
      }
      // The routine went or is being deleted while its session started: the session goes with it.
      if (!this.isPresent(routine.id)) {
        live.run.sessionId = summary.id
        this.discard(live)
        return
      }
      if (this.stopped) {
        if (summary.id) void this.deps.sessions.cancel(summary.id).catch(() => {})
        return
      }
      const current = this.runs.get(live.run.id)
      // A run that ended by itself keeps its session, which stays in the session index.
      if (current !== live) {
        if (live.intent !== null && summary.id) {
          const orphan = live.run.sessionId !== summary.id || live.timedOutWhileStarting === true
          await cleanupLateSession(this.deps.sessions, this.deps.log, summary.id, orphan)
        }
        return
      }
      if (current.intent !== null) {
        const sessionId = current.run.sessionId ?? summary.id
        if (sessionId) {
          current.run.sessionId = sessionId
          await this.deps.sessions.cancel(sessionId).catch(() => {})
          this.finishIfSessionIdle(current, sessionId, current.intent)
        } else {
          this.finish(current, current.intent, {})
        }
        return
      }
      if (routine.botId && this.deps.bots && botRef) {
        const shouldUpdateBranch =
          live.botRecordPromise !== undefined &&
          (summary.worktree !== undefined || summary.branch != null)
        if (!live.botRecordPromise || shouldUpdateBranch) {
          if (live.botRecordPromise) {
            await live.botRecordPromise
            if (await this.settleIfStoppedAfterRecord(current, routine.id, summary.id)) return
          }
          live.botRecordPromise = this.deps.bots
            .recordRun({
              botId: routine.botId,
              routine,
              run: live.run,
              sessionId: summary.id,
              projectPath: folder,
              scope: effectiveScope,
              ...(effectiveLevel !== undefined ? { level: effectiveLevel } : {}),
              agentId: effectiveAgent,
              model: effectiveModel,
              effort: effectiveEffort,
              workspace: botWorkspace,
              worktree: summary.worktree !== undefined,
              branch: summary.branch,
              bot: botRef,
            })
            .catch(() => {})
        }
        await live.botRecordPromise
        if (await this.settleIfStoppedAfterRecord(current, routine.id, summary.id)) return
      }
      if (current.run.status === 'starting') {
        current.run.status = 'running'
        this.resumeClock(current)
      }
      this.persist(current.run)
      this.emit(current.run)
      void this.publish(routine.id)
      this.setWorking()
      this.deps.log('info', `Run ${current.run.id} of ${routine.name}: ${current.run.status}`)
      void this.trim(routine.id)
    }

    if (routine.botId && this.deps.bots) {
      await runWithBotStartLock(
        this.botStartLocks,
        routine.botId,
        (release) => void (live.releaseBotStartLock = release),
        startRun,
      )
    } else {
      await startRun()
    }
  }

  /** Takes over the run a one-time routine owes; false when the start stops here. */
  private async takeOwed(live: LiveRun, routine: Routine, scheduled: boolean): Promise<boolean> {
    if (live.owed === null) return true
    const taken = await this.waits.take(routine.id, live.owed)
    live.tookOwed = taken === 'taken'
    if (taken === 'unwritten') {
      this.deferUnwrittenWait(live, routine.name, scheduled)
      return false
    }
    // Given up while this run was queued: a new time, or turned off. Run now still runs.
    if (!live.tookOwed && scheduled) live.intent ??= 'cancelled'
    return !this.settleIfStoppedBeforeStart(live, routine.id)
  }

  /** Stops startup cleanly if the routine was deleted, host stopped, or the run was cancelled. */
  private settleIfStoppedBeforeStart(live: LiveRun, routineId: string): boolean {
    if (!this.isPresent(routineId)) {
      this.discard(live)
      return true
    }
    if (this.runs.get(live.run.id) !== live || this.stopped) return true
    if (live.intent !== null) {
      this.finish(live, live.intent, {})
      return true
    }
    return false
  }

  /** Stops startup after an async Bot ledger write if the run or routine is no longer active. */
  private settleIfStoppedAfterRecord(
    live: LiveRun,
    routineId: string,
    summaryId: string,
  ): Promise<boolean> {
    return settleStoppedAfterRecord(live, routineId, summaryId, {
      isPresent: (id) => this.isPresent(id),
      stopped: this.stopped,
      isCurrent: (entry) => this.runs.get(entry.run.id) === entry,
      sessions: this.deps.sessions,
      discard: (entry) => this.discard(entry),
      stopClock: (entry) => this.stopClock(entry),
      finish: (entry, status) => this.finish(entry, status, {}),
      finishIfSessionIdle: (entry, sid, status) => this.finishIfSessionIdle(entry, sid, status),
    })
  }

  /** Deletes the sessions of old runs beyond the routine's number, except those that have to stay. */
  private async trim(routineId: string): Promise<void> {
    await this.oldRuns.trim(routineId)
    void this.publish(routineId)
  }

  /** How many sessions the routine would delete now if it kept only so many runs. */
  async countRemoved(params: {
    routineId: string
    keptRunSessions: KeptRunSessions
  }): Promise<{ count: number }> {
    if (!this.loaded) await this.load()
    this.presentOf(params.routineId)
    const removed = await this.oldRuns.beyond(params.routineId, params.keptRunSessions)
    return { count: removed.length }
  }

  private finish(live: LiveRun, status: RunStatus, result: RunEnd): void {
    if (this.runs.get(live.run.id) !== live) return
    if (!this.isPresent(live.run.routineId)) {
      this.discard(live)
      return
    }
    live.releaseBotStartLock?.()
    this.stopClock(live)
    const run: RoutineRun = {
      ...live.run,
      status,
      reason: result.reason !== undefined ? result.reason : live.run.reason,
      endedAt: this.now(),
      stopReason: result.stopReason ?? null,
      error: result.error ?? null,
      output: cutOutput(result.output ?? null),
      usage: result.usage ?? null,
      changedFiles: result.changedFiles ?? [],
      seen: !!runSessionOf(live.run) && !!this.deps.sessions.inFront?.(runSessionOf(live.run)!),
    }
    this.dequeue(run.id)
    this.runs.delete(run.id)
    if (run.sessionId && this.bySession.get(run.sessionId) === run.id) {
      this.bySession.delete(run.sessionId)
    }
    this.persist(run)
    this.emit(run)
    void this.publish(run.routineId)
    this.setWorking()
    this.notify(run, result.output ?? null)
    const finishedRoutine = this.routines.get(run.routineId)
    if (finishedRoutine?.botId && this.deps.bots) {
      void this.deps.bots
        .notifyRunEnded(finishedRoutine.botId, finishedRoutine, run)
        .catch(() => {})
    }
    if (finishedRoutine) {
      const { bots, log } = this.deps
      void deliverRun(
        { bots, log, now: this.now, note: (params) => this.call('deliver', params) },
        finishedRoutine,
        run,
        fullResult(run, result.output ?? null),
      ).then((noted) => noted && this.emit(noted))
    }
    this.settleRun(live, run)
    this.startNext()
    // One that could not start would come back at once; the scheduler looks again within a minute.
    if (run.status !== 'skipped') this.waits.review()
  }

  /**
   * Ends a run of a routine that is gone or being deleted, as the delete ends its runs: no record,
   * no notification, and its session goes with the routine.
   */
  private discard(live: LiveRun): void {
    live.abort?.abort()
    live.releaseBotStartLock?.()
    this.stopClock(live)
    this.dequeue(live.run.id)
    if (this.runs.get(live.run.id) === live) this.runs.delete(live.run.id)
    const sessionId = live.run.sessionId
    if (sessionId) {
      if (this.bySession.get(sessionId) === live.run.id) this.bySession.delete(sessionId)
      if (this.deps.sessions.has(sessionId)) {
        void this.deps.sessions.delete(sessionId).catch((error: unknown) => {
          this.deps.log('warn', `Could not delete the session of a run: ${messageOf(error)}`)
        })
      }
    }
    this.setWorking()
    this.startNext()
  }

  /** A scheduled run that has not started waits for a plan limit: its record becomes the skip. */
  private skipHeld(live: LiveRun): void {
    if (this.runs.get(live.run.id) !== live) return
    if (!this.isPresent(live.run.routineId)) {
      this.discard(live)
      return
    }
    this.stopClock(live)
    this.dequeue(live.run.id)
    this.runs.delete(live.run.id)
    const run: RoutineRun = {
      ...live.run,
      status: 'skipped',
      reason: 'plan_limit',
      sessionId: null,
      startedAt: null,
      endedAt: this.now(),
      workingMs: 0,
      seen: false,
    }
    // A skip recorded after this run started waiting is the latest; later skips follow that one.
    if (!this.lastSkips.has(run.routineId)) this.lastSkips.set(run.routineId, run)
    this.persist(run)
    this.emit(run)
    void this.publish(run.routineId)
    this.setWorking()
    this.deps.log('info', `Run ${run.id} of ${this.nameOf(run.routineId)}: skipped (plan_limit)`)
    this.settleRun(live, run)
    this.startNext()
  }

  /** Ends a launch whose one-time wait removal could not reach disk, without disabling or looping. */
  private deferUnwrittenWait(live: LiveRun, routineName: string, scheduled: boolean): void {
    if (!this.isPresent(live.run.routineId)) return this.discard(live)
    if (this.runs.get(live.run.id) !== live || this.stopped) return
    live.releaseBotStartLock?.()
    this.stopClock(live)
    this.dequeue(live.run.id)
    this.runs.delete(live.run.id)
    const run = deferredUnwrittenRun(live.run, this.now(), scheduled, live.intent)
    this.persist(run)
    this.emit(run)
    void this.publish(run.routineId)
    this.setWorking()
    this.deps.log('warn', `Deferred run ${run.id} of ${routineName}: could not persist wait state`)
    this.startNext()
  }

  /** `output` is the whole answer, of which the run's record may keep only the start. */
  private notify(run: RoutineRun, output: string | null): void {
    const sessionId = runSessionOf(run)
    if (!sessionId) return
    const name = this.nameOf(run.routineId)
    // A failed run ends too, so it follows the same switch and says why it failed.
    const failed = run.status === 'failed' || run.status === 'timed_out'
    if (!failed && run.status !== 'succeeded') return
    this.deps.events.attention(
      'routine-ended',
      sessionId,
      failed ? t('routines.failed', { name }) : name,
      resultLine(run, output),
      fullResult(run, output),
    )
  }

  private startNext(): void {
    if (this.stopped) return
    while (this.workingCount() < WORKING_RUNS && this.queued.length > 0) {
      const runId = this.queued.shift()!
      const live = this.runs.get(runId)
      if (!live || live.run.status !== 'queued') continue
      void this.begin(live)
    }
  }

  private dequeue(runId: string): void {
    const at = this.queued.indexOf(runId)
    if (at >= 0) this.queued.splice(at, 1)
  }

  private workingCount(): number {
    return [...this.runs.values()].filter((live) => !live.bound && isWorking(live.run)).length
  }

  private setWorking(): void {
    const working = [...this.runs.values()].some(
      (live) => live.run.status === 'starting' || live.run.status === 'running',
    )
    if (working === this.working) return
    this.working = working
    this.deps.events.working(working)
  }

  /** 校验并规范化额外可读文件夹路径，按平台路径规则去重并保持原顺序。 */
  private async resolveReadRoots(paths: readonly string[]): Promise<string[]> {
    const resolved: string[] = []
    const seen = new Set<string>()
    for (const folder of paths) {
      const canonical = await this.deps.resolveProject(folder)
      const key = pathKey(canonical, this.platform)
      if (seen.has(key)) continue
      seen.add(key)
      resolved.push(canonical)
    }
    return resolved
  }

  private resumeClock(live: LiveRun): void {
    if (live.workingSince === null) live.workingSince = this.now()
    this.arm(live)
  }

  private pauseWorking(live: LiveRun): void {
    pauseRunWorking(live, this.now())
  }

  private stopClock(live: LiveRun): void {
    stopRunClock(live, this.now())
  }

  private arm(live: LiveRun): void {
    const routine = this.routines.get(live.run.routineId)
    armRunLimit(
      live,
      routine ? routine.timeLimitMinutes : false,
      this.now(),
      this.timings.minuteMs,
      (entry) => void this.reachLimit(entry),
    )
  }

  private async reachLimit(live: LiveRun): Promise<void> {
    if (this.runs.get(live.run.id) !== live) return
    if (!isTimedStatus(live.run.status) || live.intent) return
    if (live.bound) return this.bound.cancel(live, 'timed_out')
    const starting = live.run.status === 'starting'
    live.intent = 'timed_out'
    live.abort?.abort()
    live.releaseBotStartLock?.()
    this.stopClock(live)
    const sessionId = live.run.sessionId
    if (starting) {
      live.timedOutWhileStarting = true
      this.finish(live, 'timed_out', {})
      if (sessionId) await cancelTimedOutSession(this.deps.sessions, this.deps.log, sessionId)
      return
    }
    if (!sessionId) return this.finish(live, 'timed_out', {})
    await this.deps.sessions.cancel(sessionId).catch((error: unknown) => {
      this.deps.log('warn', `Could not stop the run at its time limit: ${messageOf(error)}`)
      this.finish(live, 'timed_out', {})
    })
    this.finishIfSessionIdle(live, sessionId, 'timed_out')
  }

  /** Settles a timed-out or cancelled run immediately when its session has no active turn. */
  private finishIfSessionIdle(
    live: LiveRun,
    sessionId: string,
    status: 'timed_out' | 'cancelled',
  ): void {
    if (this.runs.get(live.run.id) !== live) return
    if (isSessionIdleOrGone(this.deps.sessions, sessionId)) {
      this.finish(live, status, savedTurnRunEnd(live.lastTurn))
    }
  }

  private liveOfSession(sessionId: string): LiveRun | null {
    const runId = this.bySession.get(sessionId)
    return runId ? (this.runs.get(runId) ?? null) : null
  }

  private async routineFolder(routineId: string): Promise<string> {
    const folder = path.join(this.deps.userDataPath, 'scratch', `routine-${routineId}`)
    await mkdir(folder, { recursive: true, mode: 0o700 })
    return folder
  }

  private async viewOf(routine: Routine): Promise<RoutineView> {
    const stats = await this.stats(routine.id)
    const agentId = this.agentOf(routine)
    const model = this.modelOf(routine)
    const pause = routine.enabled ? this.scheduler.pauseOf(agentId, model) : null
    const state: RoutineView['state'] = !routine.enabled
      ? isDone(routine, stats.last, this.timeZone())
        ? 'done'
        : 'off'
      : pause
        ? 'paused'
        : 'on'
    return {
      ...routine,
      state,
      nextRunAt: this.scheduler.nextRunAt(schedulerRoutine(routine, agentId, model)),
      pause: pause ? pauseView(pause) : null,
      activeRun: stats.active,
      lastRun: stats.last,
      unseen: { failed: stats.unseenFailed, ended: stats.unseenEnded },
      runs: stats.runs,
      sessions: stats.sessions,
      recent: stats.recent,
      ...this.bound.viewOf(routine),
    }
  }

  private async stats(routineId: string): Promise<RoutineRunStats> {
    if (!this.deps.threads) {
      return {
        runs: 0,
        sessions: 0,
        unseenFailed: 0,
        unseenEnded: 0,
        last: null,
        active: null,
        recent: [],
      }
    }
    return this.deps.threads.routine('stats', { routineId })
  }

  private async publish(routineId: string): Promise<void> {
    if (!this.routines.has(routineId) || this.deleting.has(routineId)) return
    try {
      // The view counts what the database holds, so its writes come first.
      if (this.writes.size > 0) await Promise.allSettled([...this.writes])
      for (;;) {
        // Read after every wait: a routine deleted meanwhile has had its removal sent, and one
        // changed meanwhile is counted again.
        const routine = this.routines.get(routineId)
        if (!routine || this.deleting.has(routineId)) return
        const view = await this.viewOf(routine)
        if (this.routines.get(routineId) !== routine || this.deleting.has(routineId)) continue
        const json = JSON.stringify(view)
        if (this.lastViews.get(routineId) === json) return
        this.lastViews.set(routineId, json)
        this.deps.events.changed(view)
        return
      }
    } catch (error) {
      // The thread store may be closing, as at quit; a view that cannot be counted is not sent.
      if (!this.stopped) {
        this.deps.log(
          'warn',
          `Could not update the view of ${this.nameOf(routineId)}: ${messageOf(error)}`,
        )
      }
    }
  }

  private routineOf(routineId: string): Routine {
    const routine = this.routines.get(routineId)
    if (!routine) throw new HostError('not_found', t('routines.notFound'))
    return routine
  }

  /** The routine, unless it is gone or being deleted. */
  private presentOf(routineId: string): Routine {
    if (this.deleting.has(routineId)) throw new HostError('not_found', t('routines.notFound'))
    return this.routineOf(routineId)
  }

  /**
   * Whether a routine is bound to the session or to one below it, which deleting it would delete
   * too: that session is the user's and never a run's to delete.
   */
  private isBound(sessionId: string): boolean {
    for (const routine of this.routines.values()) {
      const seen = new Set<string>()
      let id = routine.targetSessionId
      while (id && !seen.has(id)) {
        if (id === sessionId) return true
        seen.add(id)
        id = this.deps.sessions.summary(id)?.parentId
      }
    }
    return false
  }

  private isPresent(routineId: string): boolean {
    return this.routines.has(routineId) && !this.deleting.has(routineId)
  }

  private nameOf(routineId: string): string {
    return this.routines.get(routineId)?.name ?? t('routines.unnamed')
  }

  private save(): void {
    this.deps.file.save({ version: 1, routines: [...this.routines.values()] })
  }

  private persist(run: RoutineRun): void {
    const threads = this.deps.threads
    if (!threads) return
    const writing = threads
      .routine('put', { routineId: run.routineId, run })
      .catch((error: unknown) => {
        this.deps.log(
          'warn',
          `Could not store a run of ${this.nameOf(run.routineId)}: ${messageOf(error)}`,
        )
      })
    this.writes.add(writing)
    void writing.finally(() => this.writes.delete(writing))
  }

  private emit(run: RoutineRun): void {
    this.deps.events.run({ ...run })
  }

  private timeZone(): string {
    return this.deps?.timeZone?.() ?? systemTimeZone()
  }

  private scheduleGenerationOf(routineId: string): number {
    return this.scheduleGenerations?.get(routineId) ?? 0
  }

  private bumpScheduleGeneration(routineId: string): void {
    this.scheduleGenerations?.set(routineId, this.scheduleGenerationOf(routineId) + 1)
  }

  private assertValidSchedule(schedule: Schedule, now: number): void {
    const problem = validateSchedule(schedule, now, this.timeZone())
    if (problem) throw new HostError('invalid_params', scheduleProblemMessage(problem))
  }

  private clearUnseen(routineIds: readonly string[]): Promise<void> {
    const mark = this.deps.threads ? (id: string) => this.call('markSeen', { routineId: id }) : null
    return clearUnseenForDisabledRoutines(mark, routineIds)
  }

  private call<K extends RoutineCallName>(
    name: K,
    params: RoutineCalls[K]['params'],
  ): Promise<RoutineCalls[K]['result']> {
    if (!this.deps.threads) return Promise.reject(new Error(t('threadDb.notOpen')))
    return this.deps.threads.routine(name, params)
  }
}

export { routineName }
