// A task as the agent host keeps it in the thread database, and the database calls on it. Only the
// host writes these records; the check on reading guards what the engine relies on.

import { isContinuePausedInfo, type SessionPinScope } from '@shared/agent-host'
import { isAgentId } from '@shared/agents'
import { isTaskPermissionPolicy, type TaskPermissionPolicy } from '@shared/permission-modes'
import {
  DELIVERABLE_DETAIL_CHARS,
  DELIVERABLE_PATH_CHARS,
  DELIVERABLE_TITLE_CHARS,
  DELIVERABLE_URL_CHARS,
  LEGACY_OFFICIAL,
  MAX_STEP_DELIVERABLES,
  MAX_WORKFLOW_PARALLEL,
  WORKFLOW_SOURCES,
  isAutoModelPool,
  isHeldByUser,
  isPace,
  isPendingRemoteStop,
  isPickedBy,
  isStepMode,
  isStepOutput,
  isStepPermissionCap,
  isStepPick,
  isStepUserInput,
  isTaskCircuitBreaker,
  isTaskStepModelPolicy,
  type AutoModelCandidate,
  type AutoPoolSource,
  type BlockedReason,
  type HeldByUser,
  type LegacyOfficial,
  type Pace,
  type PendingRemoteStop,
  type PickedBy,
  type PoolCandidateDiagnostic,
  type PoolCandidateIssue,
  type RoundState,
  type SentBack,
  type StepDeliverable,
  type StepUserInput,
  type Workflow,
  type WorkflowSource,
  type StepPick,
  type StuckReason,
  type TaskCircuitBreaker,
  type TaskEnd,
  type TaskNote,
  type TaskStatus,
  type TaskStepModelPolicy,
} from '@shared/workflow'
import type { WorktreeHold } from '@shared/git'
import type { AgentId } from '@shared/thread'
import type { WorktreeRecord } from '../storage'
import { isRemoteLaunch, type RemoteLaunch } from './remote-launch'

export const TASK_ID = /^t-[0-9a-f]{12}$/

/** Where steps work: the task's own folder, or a parallel branch's worktree. */
export interface LaneRecord {
  id: string // 'main' for the task's own
  parent: string | null
  /** Null outside Git, where every step works in the project folder, and until it is made. */
  worktree: WorktreeRecord | null
  /** The commit a parallel branch's worktree is cut from when its first step starts. */
  base: string | null
  state: 'open' | 'merged' | 'abandoned' | 'removed'
  /** Why its worktree is still there although the branch is done with. */
  kept?: WorktreeHold[]
  createdAt: number
}

/** The files of one repository before a step with `allowed_paths` began. */
export interface PathBase {
  cwd: string
  /** Where `cwd` is in the step's folder, empty for the folder itself. */
  prefix: string
  /** The Git tree that holds them. */
  tree: string
}

export function isPathBases(value: unknown): value is PathBase[] {
  return (
    Array.isArray(value) &&
    value.every(
      (base) =>
        isRecord(base) && isString(base.cwd) && isString(base.prefix) && isString(base.tree),
    )
  )
}

/** A pick held for a step that has not started: made by an agent ahead of it. */
export interface HeldPick {
  by: StepPick
  pickedBy: PickedBy
  reason: string | null
}

export interface RoundRecord {
  id: string
  stepId: string
  n: number
  state: RoundState
  by: StepPick | null
  pickedBy: PickedBy
  reason: string | null
  sessionId: string | null
  /** 远端步骤运行的目标主机 ID；本机步骤省略或为 null。 */
  hostId?: string | null
  /** 远端步骤运行的目标主机名称；本机步骤省略或为 null。 */
  hostName?: string | null
  /** 远端步骤在目标主机上的项目目录路径；本机步骤省略或为 null。 */
  projectPath?: string | null
  lane: string
  queuedAt: number
  startedAt: number | null
  /** Epoch ms when a stuck/held round was resumed in-session, used to ignore prior failed turns. */
  resumedAt?: number | null
  endedAt: number | null
  outcome: string | null
  note: string | null
  document: { artifactId: string; version: number; title: string } | null
  /** The user chose its outcome anew once it was done: what its agent had reported, and why. */
  changed?: { from: string; note: string | null }
  /** Sibling branch work stopped when this round's back arrow crossed before a split. */
  cutBeside?: CutBranch[]
  /** Files and links its report handed over; a record stored before them has none. */
  deliverables?: StepDeliverable[]
  sentBack: SentBack | null
  /** Its work was sent back, and the task ended early before anyone began it again. */
  notRedone?: true
  /** The person's note when they retried it. */
  retryNote: string | null
  stuck: { reason: StuckReason; detail: string | null } | null
  asking: boolean
  /** 仅 interactive 步骤：Agent 已正常结束本轮回复，正在等待用户在会话内继续多轮对话。 */
  awaitingUser?: boolean
  /** Set while the user holds this round after stopping or speaking into it; omitted otherwise. */
  heldByUser?: HeldByUser
  /** What its agent asked the user; the round waits for the answer, also over a restart. */
  question?: string
  /**
   * When the turn that asked it ended, by the clock of the paired computer it ran on; absent for a
   * step here and from a round stored before 0.1.104.
   */
  askedAt?: number
  /** True while this round is gracefully paused because the task's global circuit breaker tripped. */
  pausedByCircuitBreaker?: boolean
  /** Lanes still to merge into its folder at a join, the files in conflict, or why it failed. */
  merge: { lanes: string[]; conflicts: string[]; error: string | null } | null
  /** What the files it changed are found against; only on a step with `allowed_paths`, in Git. */
  pathBase?: PathBase[]
  /** The paired computer recorded the files again for this round, which reuses its session. */
  pathsRecorded?: boolean
  /** Its start on the paired computer, until that is answered. */
  launch?: RemoteLaunch
  /** It was reminded once to report or pick after a turn ended without it. */
  reminded: boolean
  /** A turn started in its session since it began or was reminded. */
  turned: boolean
  /** The steps its agent picks for, those picked, and the picks refused in a row. */
  picks: { needed: string[]; made: string[]; refusals: number } | null
  /** The step's review that its pick may share an agent and model with, as the only choice. */
  reviewShared: boolean
  /**
   * True when this local round runs without Kettu MCP and reports via a fenced
   * `kettu-step-report` block in its reply instead of calling `report_step`.
   */
  structuredReport?: boolean
  /** Structured user input submitted on `input` steps or retrigger actions. */
  userInput?: StepUserInput | null
  /** Agent-generated concise dynamic title (separate from immutable system step prefix). */
  generatedTitle?: string | null
  /** True once the user manually renamed this step session's suffix. */
  titleLocked?: boolean
  /** Named skills or MCP servers the paired computer lacked when this remote round started. */
  missingTools?: string[]
  /** Remote-clock turn snapshot observed while this round ran, for safe deferred stops and hold tracking. */
  remoteTurn?: {
    startedAt?: number | null
    userTurnAt?: number | null
    handledUserTurnAt?: number | null
  }
  /**
   * A used-up plan limit stopped its session's last turn, and when the session carries on; absent
   * from a round stored before.
   */
  limited?: Extract<BlockedReason, { kind: 'limit' }> | null
}

/** A round the user cut short by leaving its step out, as it was, to go back to it. */
export interface CutRound {
  roundId: string
  state: Extract<RoundState, 'working' | 'picking' | 'reviewing' | 'person' | 'stuck'>
  stuck: RoundRecord['stuck']
}

/** Sibling branch work cut short when a round sent the flow back before a split. */
export interface CutBranch {
  stepId: string
  /** The lanes it was reached from. */
  arrivals: string[]
  cut?: CutRound
  /** Accepted picks made by the cut picking round before `stopFrom` cleared `task.ahead`. */
  ahead?: Record<string, HeldPick & { roundId: string | null }>
  /** Unanswered remote launch request identity preserved across capture and restore. */
  launch?: RemoteLaunch
  /** True when captured work was unfinished and must stay held if restored as waiting. */
  held?: boolean
  sentBack: SentBack | null
  retryNote: string | null
  userInput?: StepUserInput | null
}

/** How a step the user left out was passed, to take that back; a pass is no round. */
export interface PassedStep {
  /** The lanes it was reached from. */
  arrivals: string[]
  /** The task's last round then: what came of the pass is after it. */
  after: string | null
  cut?: CutRound
  sentBack: SentBack | null
  retryNote: string | null
  userInput?: StepUserInput | null
}

/** A step activated by an arrow that has not started: at a join, for a pick, or blocked. */
export interface WaitingRecord {
  stepId: string
  since: number
  /** The lanes it was reached from, in order; more than one at a join. */
  arrivals: string[]
  sentBack: SentBack | null
  retryNote: string | null
  /** Optional structured user input carried from a retrigger into the next round. */
  userInput?: StepUserInput | null
  blocked: BlockedReason | null
  /** True when `load({ hold: true })` paused this waiting step until the user explicitly retries. */
  heldAtStart?: boolean
  /** The start of its last round on a paired computer, which got no answer and may have arrived. */
  launch?: RemoteLaunch
  /** The round whose agent picks who does it, while it has not. */
  picker: string | null
  /** The step's round that leaving it out cut short, until the step is passed. */
  cut?: CutRound
}

export interface TaskRecord {
  id: string
  projectPath: string
  title: string
  /** True once the user explicitly provided or renamed the task title; locks out auto-title updates. */
  titleManuallySet?: boolean
  /** Client BCP 47 language captured at task start for auto-generated task & step titles. */
  language?: string
  text: string
  workflowId: string
  workflowName: string
  /** `official` for a workflow that shipped with Kettu before v0.1.2; no new task gets it. */
  workflowSource: WorkflowSource | LegacyOfficial
  workflowHash: string
  /** Locked when the task started. */
  workflow: Workflow
  /** Legacy pace hint kept optional for older persisted records; omitted on new tasks. */
  pace?: Pace
  /** Legacy pace reason kept optional for older persisted records; omitted on new tasks. */
  paceReason?: string | null
  /** The first step's agent and the tray's option values for it. */
  first: { agentId: AgentId; options: Record<string, string | boolean> }
  /** Originating session's agent, model and effort captured at task start; absent on older records. */
  origin?: StepPick | null
  /** Task-level permission policy applied across steps; absent from records stored before it. */
  permission?: TaskPermissionPolicy | null
  /** Task-level step model policy overriding host defaults; absent from records stored before it. */
  stepModel?: TaskStepModelPolicy | null
  /** Snapshotted effective Auto candidate pool locked for this task; null means unrestricted. */
  autoPool?: AutoModelCandidate[] | null
  /** Whether this task's effective Auto pool came from host settings or a per-task override. */
  autoPoolSource?: AutoPoolSource | null
  /** Step ids whose workflow-level pin was explicitly cleared back to Auto for this task. */
  ignoredWorkflowPins?: string[]
  /** Step ids where the user explicitly approved same-model review after a pool conflict. */
  allowSharedReviewSteps?: string[]
  /** 本次工作流级跳过本地套餐限额预检标记；缺省表示保留默认限额保护等待。 */
  ignorePlanLimits?: boolean
  /** Optional global circuit breaker config and pause state; absent on older records. */
  circuitBreaker?: TaskCircuitBreaker | null
  /** Epoch ms when the task entered a user-held pause (excluded from active duration breaker). */
  heldSince?: number | null
  /** Remote step sessions whose stop failed while offline and wait to retry on reconnect. */
  pendingRemoteStops?: PendingRemoteStop[]
  /**
   * The steps the user left out, which the task passes through. Omitted while the user left none
   * out, and empty once they took every one in again.
   */
  skipped?: string[]
  /** The left out steps the task has passed by now, by step id. */
  passed?: Record<string, PassedStep>
  /** The user ended it as done before its last step; omitted otherwise. */
  endedEarly?: true
  pins: Record<string, StepPick>
  status: TaskStatus
  end: TaskEnd | null
  rounds: RoundRecord[]
  waiting: WaitingRecord[]
  lanes: LaneRecord[]
  /** Times each arrow was taken, by `step/outcome`; a review sent back counts as `step#review`. */
  arrows: Record<string, number>
  /** Trips Retry allowed past an arrow back's limit. */
  extra: Record<string, number>
  /** Picks made ahead of steps that start later, as behind a person's step or a review. */
  ahead: Record<string, HeldPick & { roundId: string | null }>
  notes: TaskNote[]
  /** An end that waits on merging its branch into the task's folder. */
  ending: {
    roundId: string
    /** The left out step whose arrow ends the task, in place of a round. */
    stepId?: string
    end: TaskEnd
    lane: string
    conflicts: string[]
    error: string | null
    /** The round's agent was told to resolve it; the user is asked only once that agent stops. */
    byAgent?: boolean
  } | null
  /** It needed the person when last looked at, so a notification went out. */
  needing: boolean
  from: { sessionId: string } | null
  /**
   * Whether the turn that started it was set off by someone else's text, which every step keeps;
   * absent from records stored before 0.1.97.
   */
  outside?: boolean
  /** Whether the session that started it had come through a channel, which every step keeps. */
  channel?: true
  pinnedAt: number | null
  pinScope?: SessionPinScope
  archivedAt: number | null
  unread: boolean
  /** The user marked it unread, which only opening it, or writing in it, takes back. */
  manualUnread?: true
  createdAt: number
  updatedAt: number
  endedAt: number | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const isString = (value: unknown): value is string => typeof value === 'string'
const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0
const isNullableTime = (value: unknown): value is number | null => value === null || isTime(value)
const isNullableString = (value: unknown): value is string | null =>
  value === null || isString(value)
const isStringList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isString)
const isCountMap = (value: unknown): value is Record<string, number> =>
  isRecord(value) &&
  Object.values(value).every((n) => Number.isSafeInteger(n) && (n as number) >= 0)

const ROUND_STATES: ReadonlySet<unknown> = new Set<RoundState>([
  'queued',
  'starting',
  'working',
  'picking',
  'reviewing',
  'person',
  'stuck',
  'done',
  'stopped',
])
const STATUSES: ReadonlySet<unknown> = new Set<TaskStatus>([
  'running',
  'done',
  'dropped',
  'cancelled',
])
const SOURCES: ReadonlySet<unknown> = new Set<TaskRecord['workflowSource']>([
  LEGACY_OFFICIAL,
  ...WORKFLOW_SOURCES,
])
const LANE_STATES: ReadonlySet<unknown> = new Set(['open', 'merged', 'abandoned', 'removed'])
const CUT_STATES: ReadonlySet<unknown> = new Set<CutRound['state']>([
  'working',
  'picking',
  'reviewing',
  'person',
  'stuck',
])

function isWorktree(value: unknown): value is WorktreeRecord {
  return (
    isRecord(value) &&
    isString(value.path) &&
    isString(value.branch) &&
    isString(value.base) &&
    isString(value.baseOid)
  )
}

function isSentBack(value: unknown): value is SentBack {
  return (
    isRecord(value) &&
    isString(value.stepId) &&
    isString(value.roundId) &&
    isNullableString(value.outcome) &&
    isNullableString(value.note) &&
    isStringList(value.comments) &&
    (value.by === 'agent' || value.by === 'person') &&
    Number.isSafeInteger(value.count) &&
    Number.isSafeInteger(value.limit)
  )
}

const POOL_ISSUES: ReadonlySet<unknown> = new Set<PoolCandidateIssue>([
  'disabled',
  'removed',
  'harness',
  'not_allowed',
  'model',
  'tools',
  'limit',
])

function isPoolCandidateDiagnostic(value: unknown): value is PoolCandidateDiagnostic {
  return (
    isRecord(value) &&
    isAgentId(value.agentId) &&
    isString(value.model) &&
    POOL_ISSUES.has(value.why) &&
    (value.missingTools === undefined || isStringList(value.missingTools)) &&
    (value.resetsAt === undefined || isNullableTime(value.resetsAt))
  )
}

function isBlocked(value: unknown): value is BlockedReason {
  if (!isRecord(value)) return false
  switch (value.kind) {
    case 'limit':
      return (
        isAgentId(value.agentId) &&
        isNullableTime(value.resetsAt) &&
        (value.continuePaused === undefined || isContinuePausedInfo(value.continuePaused)) &&
        (value.limitResetsAt === undefined || isNullableTime(value.limitResetsAt))
      )
    case 'unusable':
      return isAgentId(value.agentId) && isString(value.why)
    case 'tools':
      return isStringList(value.missing)
    case 'no_agent':
    case 'no_picker':
      return true
    case 'picking':
      return isString(value.roundId)
    case 'host_offline':
      return isString(value.host) && isNullableString(value.hostId)
    case 'host_unknown':
      return isString(value.host)
    case 'project_unknown':
      return isString(value.host) && isString(value.project)
    case 'pool_unavailable':
      return (
        typeof value.empty === 'boolean' &&
        Array.isArray(value.issues) &&
        value.issues.every(isPoolCandidateDiagnostic)
      )
    case 'pool_conflict':
      return (
        (value.conflict === 'pin' || value.conflict === 'review') &&
        (value.agentId === undefined || isAgentId(value.agentId)) &&
        (value.model === undefined || isNullableString(value.model)) &&
        (value.reviewedSteps === undefined || isStringList(value.reviewedSteps))
      )
    default:
      return false
  }
}

function isLane(value: unknown): value is LaneRecord {
  return (
    isRecord(value) &&
    isString(value.id) &&
    isNullableString(value.parent) &&
    (value.worktree === null || isWorktree(value.worktree)) &&
    isNullableString(value.base) &&
    LANE_STATES.has(value.state) &&
    isTime(value.createdAt)
  )
}

/** A file or link as `report_step` stores it, which only the host writes. */
export function isStepDeliverable(value: unknown): value is StepDeliverable {
  if (!isRecord(value)) return false
  const { kind, title, detail } = value
  if (!isString(title) || title.length === 0 || title.length > DELIVERABLE_TITLE_CHARS) return false
  if (!(detail === null || (isString(detail) && detail.length <= DELIVERABLE_DETAIL_CHARS)))
    return false
  if (kind === 'file') return isString(value.path) && value.path.length <= DELIVERABLE_PATH_CHARS
  if (kind === 'link') {
    return (
      isString(value.url) &&
      value.url.length <= DELIVERABLE_URL_CHARS &&
      /^https?:\/\//i.test(value.url)
    )
  }
  return false
}

function isRound(value: unknown): value is RoundRecord {
  if (!isRecord(value)) return false
  const doc = value.document
  const merge = value.merge
  const picks = value.picks
  return (
    isString(value.id) &&
    isString(value.stepId) &&
    Number.isSafeInteger(value.n) &&
    ROUND_STATES.has(value.state) &&
    (value.by === null || isStepPick(value.by)) &&
    isPickedBy(value.pickedBy) &&
    isNullableString(value.reason) &&
    isNullableString(value.sessionId) &&
    (value.hostId === undefined || isNullableString(value.hostId)) &&
    (value.hostName === undefined || isNullableString(value.hostName)) &&
    (value.projectPath === undefined || isNullableString(value.projectPath)) &&
    isString(value.lane) &&
    isTime(value.queuedAt) &&
    isNullableTime(value.startedAt) &&
    (value.resumedAt === undefined || isNullableTime(value.resumedAt)) &&
    isNullableTime(value.endedAt) &&
    isNullableString(value.outcome) &&
    isNullableString(value.note) &&
    (doc === null ||
      (isRecord(doc) &&
        isString(doc.artifactId) &&
        Number.isSafeInteger(doc.version) &&
        isString(doc.title))) &&
    (value.changed === undefined ||
      (isRecord(value.changed) &&
        isString(value.changed.from) &&
        isNullableString(value.changed.note))) &&
    (value.cutBeside === undefined ||
      (Array.isArray(value.cutBeside) && value.cutBeside.every(isCutBranch))) &&
    (value.deliverables === undefined ||
      (Array.isArray(value.deliverables) &&
        value.deliverables.length <= MAX_STEP_DELIVERABLES &&
        value.deliverables.every(isStepDeliverable))) &&
    (value.sentBack === null || isSentBack(value.sentBack)) &&
    (value.notRedone === undefined || value.notRedone === true) &&
    isNullableString(value.retryNote) &&
    isStuck(value.stuck) &&
    typeof value.asking === 'boolean' &&
    (value.awaitingUser === undefined || typeof value.awaitingUser === 'boolean') &&
    (value.heldByUser === undefined || isHeldByUser(value.heldByUser)) &&
    (value.question === undefined || isString(value.question)) &&
    (value.askedAt === undefined || isTime(value.askedAt)) &&
    (value.pausedByCircuitBreaker === undefined ||
      typeof value.pausedByCircuitBreaker === 'boolean') &&
    (merge === null ||
      (isRecord(merge) &&
        isStringList(merge.lanes) &&
        isStringList(merge.conflicts) &&
        isNullableString(merge.error))) &&
    (value.pathBase === undefined || isPathBases(value.pathBase)) &&
    (value.pathsRecorded === undefined || typeof value.pathsRecorded === 'boolean') &&
    (value.launch === undefined || isRemoteLaunch(value.launch)) &&
    typeof value.reminded === 'boolean' &&
    typeof value.turned === 'boolean' &&
    (picks === null ||
      (isRecord(picks) &&
        isStringList(picks.needed) &&
        isStringList(picks.made) &&
        Number.isSafeInteger(picks.refusals))) &&
    typeof value.reviewShared === 'boolean' &&
    (value.structuredReport === undefined || typeof value.structuredReport === 'boolean') &&
    (value.userInput === undefined ||
      value.userInput === null ||
      isStepUserInput(value.userInput)) &&
    (value.generatedTitle === undefined || isNullableString(value.generatedTitle)) &&
    (value.titleLocked === undefined || typeof value.titleLocked === 'boolean') &&
    (value.missingTools === undefined || isStringList(value.missingTools)) &&
    (value.remoteTurn === undefined ||
      (isRecord(value.remoteTurn) &&
        (value.remoteTurn.startedAt === undefined || isNullableTime(value.remoteTurn.startedAt)) &&
        (value.remoteTurn.userTurnAt === undefined ||
          isNullableTime(value.remoteTurn.userTurnAt)) &&
        (value.remoteTurn.handledUserTurnAt === undefined ||
          isNullableTime(value.remoteTurn.handledUserTurnAt)))) &&
    (value.limited === undefined ||
      value.limited === null ||
      (isBlocked(value.limited) && value.limited.kind === 'limit'))
  )
}

function isStuck(value: unknown): value is RoundRecord['stuck'] {
  return (
    value === null || (isRecord(value) && isString(value.reason) && isNullableString(value.detail))
  )
}

function isCutRound(value: unknown): value is CutRound {
  return (
    isRecord(value) &&
    isString(value.roundId) &&
    CUT_STATES.has(value.state) &&
    isStuck(value.stuck)
  )
}

function isCutBranch(value: unknown): value is CutBranch {
  return (
    isRecord(value) &&
    isString(value.stepId) &&
    isStringList(value.arrivals) &&
    (value.cut === undefined || isCutRound(value.cut)) &&
    (value.ahead === undefined ||
      (isRecord(value.ahead) && Object.values(value.ahead).every(isHeld))) &&
    (value.launch === undefined || isRemoteLaunch(value.launch)) &&
    (value.held === undefined || typeof value.held === 'boolean') &&
    (value.sentBack === null || isSentBack(value.sentBack)) &&
    isNullableString(value.retryNote) &&
    (value.userInput === undefined || value.userInput === null || isStepUserInput(value.userInput))
  )
}

function isPassedStep(value: unknown): value is PassedStep {
  return (
    isRecord(value) &&
    isStringList(value.arrivals) &&
    isNullableString(value.after) &&
    (value.cut === undefined || isCutRound(value.cut)) &&
    (value.sentBack === null || isSentBack(value.sentBack)) &&
    isNullableString(value.retryNote) &&
    (value.userInput === undefined || value.userInput === null || isStepUserInput(value.userInput))
  )
}

function isWaiting(value: unknown): value is WaitingRecord {
  return (
    isRecord(value) &&
    isString(value.stepId) &&
    isTime(value.since) &&
    isStringList(value.arrivals) &&
    (value.sentBack === null || isSentBack(value.sentBack)) &&
    isNullableString(value.retryNote) &&
    (value.userInput === undefined ||
      value.userInput === null ||
      isStepUserInput(value.userInput)) &&
    (value.blocked === null || isBlocked(value.blocked)) &&
    (value.heldAtStart === undefined || typeof value.heldAtStart === 'boolean') &&
    (value.launch === undefined || isRemoteLaunch(value.launch)) &&
    isNullableString(value.picker) &&
    (value.cut === undefined || isCutRound(value.cut))
  )
}

function isHeld(value: unknown): boolean {
  return (
    isRecord(value) &&
    isStepPick(value.by) &&
    isPickedBy(value.pickedBy) &&
    isNullableString(value.reason) &&
    isNullableString(value.roundId)
  )
}

// The workflow was checked when the task started; this guards only what the engine reads of it.
function isLockedWorkflow(value: unknown): value is Workflow {
  return (
    isRecord(value) &&
    isString(value.name) &&
    (value.shortName === undefined || isString(value.shortName)) &&
    Number.isSafeInteger(value.sendBackLimit) &&
    (value.parallel === undefined ||
      (typeof value.parallel === 'number' &&
        Number.isSafeInteger(value.parallel) &&
        value.parallel >= 1 &&
        value.parallel <= MAX_WORKFLOW_PARALLEL)) &&
    (value.maxRounds === undefined ||
      (typeof value.maxRounds === 'number' &&
        Number.isSafeInteger(value.maxRounds) &&
        value.maxRounds >= 1)) &&
    (value.maxDurationMinutes === undefined ||
      (typeof value.maxDurationMinutes === 'number' &&
        Number.isSafeInteger(value.maxDurationMinutes) &&
        value.maxDurationMinutes >= 1)) &&
    Array.isArray(value.steps) &&
    value.steps.length > 0 &&
    value.steps.every(
      (step) =>
        isRecord(step) &&
        isString(step.id) &&
        isString(step.name) &&
        (step.prefix === undefined || isString(step.prefix)) &&
        (step.mode === undefined || isStepMode(step.mode)) &&
        (step.output === undefined || isStepOutput(step.output)) &&
        isString(step.prompt) &&
        (step.by === 'agent' || step.by === 'you') &&
        isString(step.handIn) &&
        typeof step.youReview === 'boolean' &&
        (step.interactive === undefined || typeof step.interactive === 'boolean') &&
        isStringList(step.reviewOf) &&
        isRecord(step.tools) &&
        isStringList(step.tools.mcp) &&
        isStringList(step.tools.skills) &&
        (step.role === undefined || isString(step.role)) &&
        (step.host === undefined || isString(step.host)) &&
        (step.project === undefined || isString(step.project)) &&
        (step.permission === undefined || isStepPermissionCap(step.permission)) &&
        (step.allowedPaths === undefined || isStringList(step.allowedPaths)) &&
        Array.isArray(step.outcomes) &&
        step.outcomes.every(
          (outcome) =>
            isRecord(outcome) &&
            isString(outcome.name) &&
            isStringList(outcome.to) &&
            (outcome.end === null || outcome.end === 'done' || outcome.end === 'dropped'),
        ),
    )
  )
}

/** A stored task, or null when it does not read. */
export function taskRecordOf(value: unknown): TaskRecord | null {
  if (!isRecord(value)) return null
  const first = value.first
  const ending = value.ending
  const ok =
    isString(value.id) &&
    TASK_ID.test(value.id) &&
    isString(value.projectPath) &&
    isString(value.title) &&
    (value.titleManuallySet === undefined || typeof value.titleManuallySet === 'boolean') &&
    (value.language === undefined || isString(value.language)) &&
    isString(value.text) &&
    isString(value.workflowId) &&
    isString(value.workflowName) &&
    SOURCES.has(value.workflowSource) &&
    isString(value.workflowHash) &&
    isLockedWorkflow(value.workflow) &&
    (value.pace === undefined || isPace(value.pace)) &&
    (value.paceReason === undefined || isNullableString(value.paceReason)) &&
    isRecord(first) &&
    isAgentId(first.agentId) &&
    isRecord(first.options) &&
    (value.origin === undefined || value.origin === null || isStepPick(value.origin)) &&
    (value.permission === undefined ||
      value.permission === null ||
      isTaskPermissionPolicy(value.permission)) &&
    (value.stepModel === undefined ||
      value.stepModel === null ||
      isTaskStepModelPolicy(value.stepModel)) &&
    (value.autoPool === undefined || value.autoPool === null || isAutoModelPool(value.autoPool)) &&
    (value.autoPoolSource === undefined ||
      value.autoPoolSource === null ||
      value.autoPoolSource === 'settings' ||
      value.autoPoolSource === 'override') &&
    (value.ignoredWorkflowPins === undefined || isStringList(value.ignoredWorkflowPins)) &&
    (value.allowSharedReviewSteps === undefined || isStringList(value.allowSharedReviewSteps)) &&
    (value.ignorePlanLimits === undefined || typeof value.ignorePlanLimits === 'boolean') &&
    (value.circuitBreaker === undefined ||
      value.circuitBreaker === null ||
      isTaskCircuitBreaker(value.circuitBreaker)) &&
    (value.heldSince === undefined || isNullableTime(value.heldSince)) &&
    (value.pendingRemoteStops === undefined ||
      (Array.isArray(value.pendingRemoteStops) &&
        value.pendingRemoteStops.every(isPendingRemoteStop))) &&
    (value.skipped === undefined || isStringList(value.skipped)) &&
    (value.passed === undefined ||
      (isRecord(value.passed) && Object.values(value.passed).every(isPassedStep))) &&
    (value.endedEarly === undefined || value.endedEarly === true) &&
    isRecord(value.pins) &&
    Object.values(value.pins).every(isStepPick) &&
    STATUSES.has(value.status) &&
    (value.end === null || value.end === 'done' || value.end === 'dropped') &&
    Array.isArray(value.rounds) &&
    value.rounds.every(isRound) &&
    Array.isArray(value.waiting) &&
    value.waiting.every(isWaiting) &&
    Array.isArray(value.lanes) &&
    value.lanes.length > 0 &&
    value.lanes.every(isLane) &&
    isCountMap(value.arrows) &&
    isCountMap(value.extra) &&
    isRecord(value.ahead) &&
    Object.values(value.ahead).every(isHeld) &&
    Array.isArray(value.notes) &&
    value.notes.every((note) => isRecord(note) && isTime(note.at) && isString(note.text)) &&
    (ending === null ||
      (isRecord(ending) &&
        isString(ending.roundId) &&
        (ending.stepId === undefined || isString(ending.stepId)) &&
        (ending.end === 'done' || ending.end === 'dropped') &&
        isString(ending.lane) &&
        isStringList(ending.conflicts) &&
        isNullableString(ending.error))) &&
    typeof value.needing === 'boolean' &&
    (value.from === null || (isRecord(value.from) && isString(value.from.sessionId))) &&
    (value.outside === undefined || typeof value.outside === 'boolean') &&
    (value.channel === undefined || value.channel === true) &&
    isNullableTime(value.pinnedAt) &&
    isNullableTime(value.archivedAt) &&
    typeof value.unread === 'boolean' &&
    (value.manualUnread === undefined || value.manualUnread === true) &&
    isTime(value.createdAt) &&
    isTime(value.updatedAt) &&
    isNullableTime(value.endedAt)
  if (!ok) return null
  const task = structuredClone(value) as unknown as TaskRecord
  if (task.pinnedAt === null || (task.pinScope !== 'project' && task.pinScope !== 'sidebar')) {
    delete task.pinScope
  }
  return task
}

/** Applies pin and archive transitions to a task record, clearing any pin when archived. */
export function applyTaskPinAndArchive(
  task: TaskRecord,
  change: { pinned?: boolean; pinScope?: SessionPinScope; archived?: boolean },
  now: number,
): void {
  if (change.pinned === false) {
    task.pinnedAt = null
    delete task.pinScope
  } else if (change.pinned === true) {
    const nextScope: SessionPinScope = change.pinScope ?? 'global'
    const currentScope: SessionPinScope | null =
      task.pinnedAt === null
        ? null
        : task.pinScope === 'project' || task.pinScope === 'sidebar'
          ? task.pinScope
          : 'global'
    if (currentScope !== nextScope) {
      task.pinnedAt = now
      if (nextScope === 'project' || nextScope === 'sidebar') task.pinScope = nextScope
      else delete task.pinScope
    }
  }
  if (change.archived !== undefined) {
    task.archivedAt = change.archived ? now : null
    if (change.archived) {
      task.pinnedAt = null
      delete task.pinScope
    }
  }
}

/** What the thread worker does with tasks, which share its database. */
export interface TaskCalls {
  /** Adds the task or replaces it whole. */
  put: { params: { task: TaskRecord }; result: null }
  /** Every task that reads; one that does not is left out and logged. */
  all: { params: void; result: TaskRecord[] }
  remove: { params: { taskId: string }; result: null }
}

export type TaskCallName = keyof TaskCalls

export type TaskCall = {
  [K in TaskCallName]: { name: K; params: TaskCalls[K]['params'] }
}[TaskCallName]
