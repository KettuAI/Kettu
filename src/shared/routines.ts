// Routines: prompts that Kettu sends, each run a session of its own. See the routines design.

import type { SessionSummary } from './agent-host'
import { HARNESS_IDS, harnessOf } from './agents'
import type { BotGrantLevel } from './bots'
import type { WorkflowPermissionMode } from './permission-modes'
import type { RoutineDelivery, RunDelivery } from './routine-delivery'
import type { RoutineSendMode, RoutineTargetLost, RoutineTargetView } from './routine-target'
import type { RoutineWait } from './routine-wait'
import type { AgentId, HarnessId, StopReason, TokenTotals } from './thread'
import { cutText } from './whole-text'

/** Every harness Kettu supports can run routines. */
export const ROUTINE_HARNESSES: readonly HarnessId[] = HARNESS_IDS.filter((id) => id !== 'external')

/** Whether an agent's harness can execute routines. */
export function canRunRoutines(agentId: AgentId): boolean {
  return ROUTINE_HARNESSES.includes(harnessOf(agentId))
}

/** A run's trigger. Chaining adds kinds of its own later. */
export type RunTrigger = 'schedule' | 'catch-up' | 'manual'

/** When a routine runs. Only `schedule` exists until chaining's triggers do. */
export type Schedule =
  | { kind: 'once'; at: string; timeZone?: string } // date and time 'YYYY-MM-DDTHH:mm' in timeZone (host local when omitted)
  | { kind: 'every'; minutes: number; from: number } // elapsed time, counted from an instant
  | { kind: 'weekly'; days: number[]; time: string; timeZone?: string } // 0 is Sunday; 'HH:mm' in timeZone (host local when omitted)
  | { kind: 'cron'; expression: string; timeZone?: string } // five fields in timeZone (host local when omitted)

/** What a run may do without asking, once the host answers inside it. */
export interface PermissionScope {
  level: 'read' | 'edit' | 'commands'
  web: boolean
}

const SCOPE_ASKING_MODES: Partial<
  Record<HarnessId, Partial<Record<PermissionScope['level'], string>>>
> = {
  'claude-code': { read: 'default', edit: 'default', commands: 'default' },
  codex: { read: 'read-only', edit: 'workspace-write', commands: 'workspace-write' },
  codebuddy: { read: 'default', edit: 'default', commands: 'default' },
  antigravity: { read: 'default', edit: 'default', commands: 'default' },
  grok: { read: 'default', edit: 'default', commands: 'default' },
  pi: { read: 'default', edit: 'default', commands: 'default' },
  omp: { read: 'plan', edit: 'default', commands: 'default' },
  deepseek: { read: 'read-only', edit: 'workspace-write', commands: 'workspace-write' },
  opencode: { read: 'plan', edit: 'build', commands: 'build' },
  zcode: { read: 'plan', edit: 'edit', commands: 'build' },
  trae: { read: 'plan', edit: 'default', commands: 'default' },
  doubao: { read: 'plan', edit: 'default', commands: 'default' },
  'gitlab-duo': { read: 'plan', edit: 'build', commands: 'build' },
  // Its other mode asks too, so more than reading keeps the one the user chose.
  cline: { read: 'plan' },
  'fake-agent': { read: 'ask', edit: 'ask', commands: 'ask' },
}

/**
 * Maps an agent and permission scope level to the non-full-access asking mode that enforces
 * that ceiling. Returns null for harnesses without a known mode mapping.
 */
export function askingModeForScope(
  agentId: AgentId,
  level: PermissionScope['level'],
): string | null {
  return SCOPE_ASKING_MODES[harnessOf(agentId)]?.[level] ?? null
}

/** An agent option value a routine starts with, as sessions.create takes it. */
export interface RoutineOption {
  id: string
  value: string | boolean
}

/** The routine and run reference a run's session carries. */
export interface RoutineRef {
  routineId: string
  runId: string
  trigger: RunTrigger
  scheduledFor: number | null // the scheduled time it stands for; null for Run now
  /** The run answers someone outside, and this is how far it may go. */
  outside?: BotGrantLevel
}

/** The parts of a Bot request that say which Routine's run it came from, if one did. */
export interface RoutineRequestSource {
  /** Linked Routine and run IDs when triggered from a scheduled Routine. */
  routineId?: string
  runId?: string
  /** The Routine's run answers someone outside, who had it made, changed or run. */
  outside?: true
  /** Completion report policy snapshot for a Routine run (`'always'` when omitted). */
  reportPolicy?: RoutineReportPolicy
}

/** The turn that made, changed or ran a Routine when it was not the owner's own. */
export interface RoutineHold {
  /** Someone else's text set it off, not the owner in their private chat. */
  outside: boolean
  /** The turn's level, which the Routine's runs do not go beyond. */
  level: BotGrantLevel
}

export interface Routine {
  id: string // 'r-' and 12 hex digits
  name: string // the user's, or the prompt's first line cut to 60 characters
  prompt: string // sent as written
  agentId: AgentId
  projectPath: string | null // null: the routine's own scratch folder
  /** 允许定时任务在项目目录外只读和搜索的额外本地文件夹路径列表。 */
  readRoots?: string[]
  /** Optional Bot ID that owns scheduled runs of this routine (uses Bot role, memory and alerts). */
  botId?: string | null
  /**
   * When bound to a Bot (`botId`), dynamically inherits the Bot's current agent, model, and effort
   * at runtime instead of pinning routine-level overrides.
   */
  inheritBotAgent?: boolean
  options: RoutineOption[] // model, model_config and thought_level values
  trigger: { kind: 'schedule'; schedule: Schedule }
  scope: PermissionScope
  /**
   * Optional cross-harness session permission preset applied when runs start (reusing the 4-tier
   * workflow permission model). Null or omitted keeps the legacy scope-gated asking mode.
   */
  permissionMode?: WorkflowPermissionMode | null
  /**
   * Whether runs of this routine may call `start_session` to spawn sub-sessions (off by default).
   * When enabled, spawned sub-sessions are capped to this routine's permission ceiling.
   */
  allowSubsessions?: boolean
  /**
   * Controls whether completed runs of a Bot-bound routine wake the owning Bot's main session
   * with a completion report (`'always'` by default, `'on_error'`, or `'never'`).
   * Run history, outputs, and interactive permission prompts are always preserved.
   */
  reportPolicy?: RoutineReportPolicy
  timeLimitMinutes: TimeLimitMinutes
  keptRunSessions: KeptRunSessions // the latest runs whose sessions it keeps
  /** Keeps every run's session; `keptRunSessions` is then what older versions go by. */
  keepAllRunSessions?: boolean
  /** A smaller number set on another computer, which waits for the user's answer on this one. */
  waitingKeptRunSessions?: KeptRunSessions
  enabled: boolean
  /** A session that came through a channel made or changed it, which its runs keep. */
  startedOutside?: true
  /** That session's turn, the lowest level of several; gone once the owner saves the Routine. */
  hold?: RoutineHold
  /** The chat its results go to, which only the owner picks: no draft or change carries it. */
  deliverTo?: RoutineDelivery
  /**
   * The user's own session (or a Bot's private chat) each run's prompt goes into, instead of a new
   * session per run; it runs there with that session's agent, model and folder. Null in changes
   * unbinds it.
   */
  targetSessionId?: string | null
  /**
   * The Bot whose private chat that session is, kept so the Routine stays hidden where the Bot is
   * once the session is gone; only the host sets it.
   */
  targetBotId?: string
  /** What a run does while that session works on another turn; `'queue'` when omitted. */
  sendMode?: RoutineSendMode
  /** That session is gone or took no more runs, which turned the Routine off; only the host sets it. */
  targetLost?: RoutineTargetLost
  createdAt: number
  updatedAt: number
  checkedThrough: number // every scheduled time up to here has run, been skipped or caught up
  /** The run a one-time routine still owes, since it could not start at its time. */
  waiting?: RoutineWait
}

export const TIME_LIMITS = [15, 30, 60, 120, 240] as const
export type TimeLimitMinutes = (typeof TIME_LIMITS)[number]

/** When a Bot-bound routine run wakes the owning Bot's main chat upon completion. */
export const ROUTINE_REPORT_POLICIES = ['always', 'on_error', 'never'] as const
export type RoutineReportPolicy = (typeof ROUTINE_REPORT_POLICIES)[number]

/** Default completion report policy for routines: always wake the Bot main chat. */
export const DEFAULT_ROUTINE_REPORT_POLICY: RoutineReportPolicy = 'always'

/** How many of a routine's latest runs keep their sessions, as the user may choose. */
export const KEPT_RUN_SESSIONS = [10, 25, 50, 100, 200] as const
export type KeptRunSessions = (typeof KEPT_RUN_SESSIONS)[number]

export const PROMPT_CHARS = 100_000
export const ROUTINE_NAME_CHARS = 120
export const ROUTINE_NAME_FROM_PROMPT = 60
export const ROUTINE_OPTION_LIMIT = 20
export const ROUTINE_OPTION_CHARS = 200
export const ROUTINE_READ_ROOTS_LIMIT = 20
export const ROUTINE_PATH_CHARS = 4096
export const ROUTINE_ID = /^r-[0-9a-f]{12}$/

/** A new routine, as the renderer asks for one; the host adds the rest. */
export type RoutineDraft = Omit<
  Routine,
  | 'id'
  | 'createdAt'
  | 'updatedAt'
  | 'checkedThrough'
  | 'enabled'
  | 'startedOutside'
  | 'waitingKeptRunSessions'
  | 'hold'
  | 'deliverTo'
  | 'waiting'
  | 'targetLost'
  | 'targetBotId'
> & {
  /** Optional initial enabled state (defaults to true; external migrations pass false). */
  enabled?: boolean
}

/** What `routines.update` changes: any field of the draft, and the switch; null unbinds a session. */
export type RoutineChanges = Partial<RoutineDraft> & { enabled?: boolean }

export type RunStatus =
  | 'queued' // due, waiting for a free slot
  | 'starting' // its session is being created
  | 'running'
  | 'waiting' // a permission request beyond its scope waits for the user
  | 'succeeded'
  | 'failed'
  | 'timed_out'
  | 'cancelled' // stopped by the user
  | 'interrupted' // stopped by quitting, or by the agent host stopping
  | 'skipped'

export const ACTIVE_RUN_STATUSES: readonly RunStatus[] = [
  'queued',
  'starting',
  'running',
  'waiting',
]

export const ENDED_RUN_STATUSES: readonly RunStatus[] = [
  'succeeded',
  'failed',
  'timed_out',
  'cancelled',
  'interrupted',
]

export const FAILED_RUN_STATUSES: readonly RunStatus[] = ['failed', 'timed_out']

export const isActiveRun = (status: RunStatus): boolean => ACTIVE_RUN_STATUSES.includes(status)
export const isEndedRun = (status: RunStatus): boolean => ENDED_RUN_STATUSES.includes(status)

export type RunSkipReason =
  'overlap' | 'plan_limit' | 'bot_limit' | 'bot_unavailable' | 'session_unavailable'

export interface RoutineRun {
  id: string
  routineId: string
  trigger: RunTrigger
  scheduledFor: number | null
  count: number // scheduled times it stands for: more than 1 for a catch-up or merged skips
  status: RunStatus
  reason: RunSkipReason | null // why it was skipped
  sessionId: string | null // null for a skip, and once the session is deleted or removed
  /**
   * The existing session a run of a Routine bound to one went into. It is not the run's own
   * `sessionId`, so nothing that removes the sessions of old runs ever touches it.
   */
  targetSessionId?: string
  /** It joined a turn the session already ran, so the turn's answer is not the run's. */
  joined?: true
  startedAt: number | null
  endedAt: number | null
  workingMs: number // time working, without the time waiting for approval
  stopReason: StopReason | null
  error: { message: string; detail?: string } | null
  output: string | null // the turn's answer, up to 64 KB
  usage: TokenTotals | null
  changedFiles: string[] // paths its edits touched, relative to the project
  seen: boolean
  /** What became of its result, for a routine that sends it to a chat. */
  delivery?: RunDelivery
}

/** How many runs of one routine the history reads at a time. */
export const RUNS_PAGE = 50

/** How many of a routine's latest runs its view carries, for the Routines list's run strip. */
export const RECENT_RUNS = 24

/** How much of a run's answer the strip's digest keeps: enough for its first lines. */
export const RUN_DIGEST_OUTPUT_CHARS = 400

/**
 * A run as the Routines list's strip shows it: its record without its usage or changed files,
 * the answer cut to its first `RUN_DIGEST_OUTPUT_CHARS` characters and the error to its message.
 */
export type RunDigest = Omit<RoutineRun, 'usage' | 'changedFiles' | 'error' | 'output'> & {
  error: { message: string } | null
  output: string | null
}

/** The digest of a run, as the thread database reads one. */
export function runDigest(run: RoutineRun): RunDigest {
  return {
    id: run.id,
    routineId: run.routineId,
    trigger: run.trigger,
    scheduledFor: run.scheduledFor,
    count: run.count,
    status: run.status,
    reason: run.reason,
    sessionId: run.sessionId,
    ...(run.targetSessionId ? { targetSessionId: run.targetSessionId } : {}),
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    workingMs: run.workingMs,
    stopReason: run.stopReason,
    error: run.error ? { message: run.error.message } : null,
    output: run.output === null ? null : cutText(run.output, RUN_DIGEST_OUTPUT_CHARS),
    seen: run.seen,
  }
}

/** How many runs work at once across all routines. */
export const WORKING_RUNS = 2

/** The largest output a run keeps, in bytes. */
export const RUN_OUTPUT_BYTES = 64 * 1024

export interface RoutineView extends Routine {
  state: 'on' | 'off' | 'done' | 'paused'
  nextRunAt: number | null // null while off, done or paused
  /** While its agent's plan-limit window is near: that window, which the routine waits out. */
  pause: {
    agentId: AgentId
    window: string // the plan limit's window, such as 'five_hour'
    usedPercent: number | null // null when the window is reached
    resetsAt: number | null // null when the window gives no reset; the pause then lasts an hour
  } | null
  activeRun: RoutineRun | null
  lastRun: RoutineRun | null
  unseen: { failed: number; ended: number } // runs not seen since they ended
  runs: number // every run on record, for the runs' count
  sessions: number // runs that still have a session, for the delete confirmation
  /** The latest `RECENT_RUNS` runs, newest first; hosts before it send none. */
  recent?: RunDigest[]
  /** The session its runs go into, as far as this host knows it; absent for a new one per run. */
  target?: RoutineTargetView
}

export interface RunView extends RoutineRun {
  session: SessionSummary | null
}

/** A routine's runs page, newest first, with the cursor of the page before it. */
export interface RunPage {
  runs: RunView[]
  older: number | null
}

/** What the Routines page shows of the routines file when it could not be read. */
export interface RoutinesProblem {
  reason: string
  backup: string | null // the file it was moved to
}

export const DEFAULT_SCHEDULE: Schedule = { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' }

export const DEFAULT_SCOPE: PermissionScope = { level: 'read', web: false }

export const DEFAULT_TIME_LIMIT: TimeLimitMinutes = 60

/** Also what a routine saved before the setting existed keeps. */
export const DEFAULT_KEPT_RUN_SESSIONS: KeptRunSessions = 100

const TIME_ZONE_CHARS = 100
const validTimeZones = new Map<string, boolean>()

/** Whether `value` is a valid IANA time zone accepted by `Intl.DateTimeFormat`. */
export function isTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > TIME_ZONE_CHARS) {
    return false
  }
  if (value.trim() !== value) return false
  const cached = validTimeZones.get(value)
  if (cached !== undefined) return cached
  let ok: boolean
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value })
    ok = true
  } catch {
    ok = false
  }
  if (validTimeZones.size < 256) validTimeZones.set(value, ok)
  return ok
}

function hasValidOptionalTimeZone(value: unknown): boolean {
  return value === undefined || isTimeZone(value)
}

/** Whether a schedule has the fields its kind needs, within the ranges the form allows. */
export function isSchedule(value: unknown): value is Schedule {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const schedule = value as Record<string, unknown>
  switch (schedule.kind) {
    case 'once':
      return (
        typeof schedule.at === 'string' &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(schedule.at) &&
        hasValidOptionalTimeZone(schedule.timeZone)
      )
    case 'every': {
      const minutes = schedule.minutes
      if (typeof minutes !== 'number' || !Number.isInteger(minutes)) return false
      if (minutes < 5 || minutes > 720) return false
      const from = schedule.from
      return (
        typeof from === 'number' &&
        Number.isFinite(from) &&
        from >= 0 &&
        schedule.timeZone === undefined
      )
    }
    case 'weekly':
      return (
        Array.isArray(schedule.days) &&
        schedule.days.length > 0 &&
        schedule.days.length <= 7 &&
        schedule.days.every(
          (day) => typeof day === 'number' && Number.isInteger(day) && day >= 0 && day <= 6,
        ) &&
        new Set(schedule.days).size === schedule.days.length &&
        typeof schedule.time === 'string' &&
        /^([01]\d|2[0-3]):[0-5]\d$/.test(schedule.time) &&
        hasValidOptionalTimeZone(schedule.timeZone)
      )
    case 'cron':
      return (
        typeof schedule.expression === 'string' &&
        schedule.expression.trim() !== '' &&
        schedule.expression.length <= 200 &&
        hasValidOptionalTimeZone(schedule.timeZone)
      )
    default:
      return false
  }
}

export function isPermissionScope(value: unknown): value is PermissionScope {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const scope = value as Record<string, unknown>
  return (
    (scope.level === 'read' || scope.level === 'edit' || scope.level === 'commands') &&
    typeof scope.web === 'boolean'
  )
}

export function isTimeLimit(value: unknown): value is TimeLimitMinutes {
  return (TIME_LIMITS as readonly unknown[]).includes(value)
}

export function isKeptRunSessions(value: unknown): value is KeptRunSessions {
  return (KEPT_RUN_SESSIONS as readonly unknown[]).includes(value)
}

export function isRoutineReportPolicy(value: unknown): value is RoutineReportPolicy {
  return typeof value === 'string' && (ROUTINE_REPORT_POLICIES as readonly string[]).includes(value)
}

/** Effective completion report policy of a routine; omitted defaults to `'always'`. */
export function effectiveRoutineReportPolicy(
  policy: RoutineReportPolicy | undefined,
): RoutineReportPolicy {
  return policy ?? DEFAULT_ROUTINE_REPORT_POLICY
}

export function isRunStatus(value: unknown): value is RunStatus {
  return (
    value === 'queued' ||
    value === 'starting' ||
    value === 'running' ||
    value === 'waiting' ||
    value === 'succeeded' ||
    value === 'failed' ||
    value === 'timed_out' ||
    value === 'cancelled' ||
    value === 'interrupted' ||
    value === 'skipped'
  )
}

export function isRunTrigger(value: unknown): value is RunTrigger {
  return value === 'schedule' || value === 'catch-up' || value === 'manual'
}

/** Whether a run record read from storage has every field, as its own type needs. */
export function isRoutineRun(value: unknown): value is RoutineRun {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const run = value as Record<string, unknown>
  const time = (v: unknown): boolean =>
    v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0)
  return (
    typeof run.id === 'string' &&
    typeof run.routineId === 'string' &&
    isRunTrigger(run.trigger) &&
    time(run.scheduledFor) &&
    typeof run.count === 'number' &&
    isRunStatus(run.status) &&
    (run.reason === null ||
      run.reason === 'overlap' ||
      run.reason === 'plan_limit' ||
      run.reason === 'bot_limit' ||
      run.reason === 'bot_unavailable' ||
      run.reason === 'session_unavailable') &&
    (run.sessionId === null || typeof run.sessionId === 'string') &&
    (run.targetSessionId === undefined || typeof run.targetSessionId === 'string') &&
    (run.joined === undefined || run.joined === true) &&
    time(run.startedAt) &&
    time(run.endedAt) &&
    typeof run.workingMs === 'number' &&
    run.workingMs >= 0 &&
    (run.stopReason === null || typeof run.stopReason === 'string') &&
    (run.error === null ||
      (typeof run.error === 'object' &&
        run.error !== null &&
        typeof (run.error as { message?: unknown }).message === 'string')) &&
    (run.output === null || typeof run.output === 'string') &&
    (run.usage === null || typeof run.usage === 'object') &&
    Array.isArray(run.changedFiles) &&
    run.changedFiles.every((path) => typeof path === 'string') &&
    typeof run.seen === 'boolean'
  )
}

/** The `updatedAt` of a change to `routine`: later than its last even if the clock is not. */
export function revisedAt(routine: Pick<Routine, 'updatedAt'>, now: number): number {
  return Math.max(now, routine.updatedAt + 1)
}

/** Whether `incoming` was read before the change `held` already shows, so it arrived late. */
export function isOutdatedRoutine(
  held: Pick<Routine, 'updatedAt'> | undefined,
  incoming: Pick<Routine, 'updatedAt'>,
): boolean {
  return held !== undefined && incoming.updatedAt < held.updatedAt
}

/** The session a run's conversation is in: its own, or the one its Routine is bound to. */
export function runSessionOf(
  run: Pick<RoutineRun, 'sessionId' | 'targetSessionId'> | null | undefined,
): string | null {
  return run?.sessionId ?? run?.targetSessionId ?? null
}

/** Ownership filter on the global Routines overview page. */
export type RoutineOwnershipFilter = 'all' | 'standalone' | 'bot'

/** Filters a list of routines by whether they belong to a Bot or run standalone. */
export function filterRoutinesByOwnership<T extends Pick<Routine, 'botId'>>(
  routines: readonly T[],
  filter: RoutineOwnershipFilter,
): T[] {
  if (filter === 'all') return [...routines]
  if (filter === 'bot') return routines.filter((r) => typeof r.botId === 'string' && r.botId !== '')
  return routines.filter((r) => !r.botId)
}

/** Counts total, standalone, and Bot-owned routines for filter tabs. */
export function countRoutinesByOwnership(
  routines: readonly Pick<Routine, 'botId'>[],
): Record<RoutineOwnershipFilter, number> {
  let bot = 0
  for (const routine of routines) {
    if (typeof routine.botId === 'string' && routine.botId !== '') bot++
  }
  return { all: routines.length, standalone: routines.length - bot, bot }
}
