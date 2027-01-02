// Runs tasks through their workflows. A step's agent reports through Kettu's tools and only this
// engine moves a task: it follows only the arrows the workflow draws, skips a step only for the
// user, checks that what a step hands in is there, and never judges the content. Who does a step is
// pinned by the user or picked by the agent that hands off to it; the engine only checks that a
// pick holds.

import { randomBytes } from 'node:crypto'
import { stat } from 'node:fs/promises'
import path from 'node:path'
import type { ContinuePausedInfo, SessionPinScope } from '@shared/agent-host'
import { AGENT_INBOX_ARCHIVED_LABEL } from '@shared/agent-inbox'
import {
  MAX_CHECKED_STEP_PATHS,
  MAX_OUTSIDE_LISTED,
  DEFAULT_WORKING_STEPS,
  DEFAULT_WORKFLOW_STEP_AGENT,
  DELIVERABLE_PATH_CHARS,
  MAX_TASK_NOTES,
  countCircuitBreakerRounds,
  effectiveTaskParallelLimit,
  heldByUserForText,
  isBackArrow,
  isInAutoModelPool,
  isStopIntent,
  normalizeAutoModelPool,
  stepIndex,
  stepName,
  stepModeOf,
  stepPermissionCapMode,
  stepPrefixOf,
  withStepRoles,
  workflowShortName,
  type AutoModelCandidate,
  type AutoPoolSource,
  type BlockedReason,
  type CheckLine,
  type CheckNext,
  type CircuitBreakerKind,
  type HeldByUser,
  type PickCheck,
  type PickedBy,
  type ReportCheck,
  type RoleCheck,
  type SentBack,
  type SessionTaskRef,
  type StepDeliverable,
  type StepInputAttachment,
  type StepTools,
  type StepUserInput,
  type TaskCircuitBreaker,
  type TaskStepModelPolicy,
  type Workflow,
  type WorkflowDefaultStepAgent,
  type WorkflowOutcome,
  type WorkflowStep,
  type StepPick,
  type StuckReason,
  type TaskEnd,
  type TaskStart,
  type TaskSummary,
  type TaskView,
  type TaskLeftWorktree,
  type TaskWorktreeRemoved,
  wayForward,
} from '@shared/workflow'
import {
  isWorkflowStepSystemPromptTitle,
  workflowStepFallbackTitle,
} from '@shared/workflow-step-title'
import type { HostParams, KettuRole, SessionSummary } from '@shared/agent-host'
import type { WorktreeInspection } from '@shared/git'
import { moveProviderRefs, type ProviderMoved } from '@shared/agent-providers'
import { harnessOf } from '@shared/agents'
import type { FromSession } from '@shared/thread'
import { carriedEffort } from '@shared/effort'
import {
  ACTIVE_DISPATCH_STATUSES,
  parseRemoteStepPaths,
  STEP_PATHS_TIMEOUT_MS,
  type HostBridgeAnswer,
  type HostBridgeCall,
  type HostBridgeEvent,
  type HostBridgeTarget,
  type RemoteAgentCatalog,
  type RemoteSessionInspect,
  type RemoteSessionSummary,
} from '@shared/host-dispatch'
import {
  CODEX_COLLABORATION_OPTION_ID,
  explicitTaskPermission,
  modeOptionIdFor,
  needsStepDefaultPermissionFallback,
  resolveStepEffectivePermission,
  type TaskPermissionPolicy,
  type WorkflowPermissionMode,
} from '@shared/permission-modes'
import type { AgentId, SessionProviderView } from '@shared/thread'
import { cutText } from '@shared/whole-text'
import type { MaterializedStepAttachment } from '../attachments'
import { HostError, invalidParams, notFound } from '../errors'
import { t } from '../i18n'
import type { ResolveAgentInboxOptions } from '../inbox/store'
import { SYNTHETIC_MODE_ID } from '../session-updates'
import type { LogFn, WorktreeRecord } from '../storage'
import type { SessionStart } from '../turn-origin'
import {
  formatAskingRejection,
  questionIn,
  questionOf,
  stillAsks,
  takeAnswer,
  UNANSWERED,
  type PendingSessionRequest,
} from './ask-user'
import { BranchWorktrees, type TaskWorktreeRemoval } from './branch-worktrees'
import {
  activeElapsedMs as taskActiveElapsedMs,
  extendTrippedBreakerCaps,
  hasOverdueDurationBreaker,
  MAX_BREAKER_TIMER_STEP_MS,
  nextBreakerTimerDelay,
  recordTrippedBreaker,
  reopenEndedTask,
  settleTrippedBreakerPause,
  syncHeldBreakerPause,
} from './breaker'
import { nextOf } from './check-next'
import {
  canResumeStuckEndMerge,
  endMergeRefusal,
  finalizeCompletedRound,
  recoverStrandedEnding,
  syncUserEndMergeOnBoot,
} from './end-merge'
import { cutOf, firstStep, FlowChanges, type ChangeOptions } from './flow-changes'
import type { TaskGit } from './git'
import { parseWorkflow } from './format'
import { arrowKey, forwardReach, outcomeOf, stepOf } from './graph'
import { mergeWorkflowOptions } from './host-agents'
import { flowChanged, forgetPassed, isLeftOut, landing, putBack, splitsNext } from './left-out'
import { combinePersonTriggerAttachments, resolvePersonTriggerInput } from './person-input'
import type { ResolvedWorkflow, WorkflowLibrary } from './library'
import {
  applyTaskPinAndArchive,
  TASK_ID,
  type CutBranch,
  type HeldPick,
  type LaneRecord,
  type PathBase,
  type RoundRecord,
  type TaskRecord,
  type WaitingRecord,
} from './model'
import {
  STEP_HARNESSES,
  allowsAutoFallbackTarget,
  blockedFor,
  checkPick,
  collidesWithReviewed,
  crossReviewSwitchReason,
  effectiveAutoPool,
  effortsOf,
  enforcesCrossReview,
  evaluateAutoModelPool,
  factsFor,
  historyOf,
  isPoolPickUsable,
  pickCrossReviewAlternative,
  pickFirstAutoAgent,
  poolForStep,
  poolUnavailableReason,
  resolveConcretePick,
  resolveStepPick,
  reviewed,
  selectPoolCandidate,
  type PickFacts,
  type PickInput,
  type RoleHint,
  type WorkflowAgent,
} from './picks'
import {
  againPrompt,
  carryOnPrompt,
  collectPromptAttachments,
  localStructuredAgainPrompt,
  localStructuredStepPrompt,
  notePrompt,
  parseRemoteStepReport,
  PICK_TOOL,
  reminderPrompt,
  remoteAgainPrompt,
  remoteReminderPrompt,
  remoteStepPrompt,
  REPORT_TOOL,
  resumePrompt,
  stepPrompt,
  structuredCarryOnPrompt,
  structuredResumePrompt,
  type ResolvedStepAttachment,
  type StepAttachmentResolver,
} from './prompts'
import {
  buildRemoteCreateParams,
  findRemoteTarget,
  isSelfHostRef,
  pickRemoteAgent,
  remoteSessionKey,
  resolveStepHostTarget,
  stepTargetSpecs,
} from './remote'
import { beginLaunch, launchUnanswered, startMissed } from './remote-launch'
import { noteRemoteTurn, RemoteStopManager, resetRemoteTurnForSend } from './remote-stops'
import { checkRoleUses, missingRolesText, type RoleHost, type RoleUse } from './role-check'
import { isMultiRepoWorktree, recordStepFiles, repoKey, stepFilesOutside } from './step-paths'
import { mergeWorktreeBranch, worktreeMergeState, worktreeUncommitted } from './worktree-git'
import {
  relocateWorktreeFile,
  resolveRealMappings,
  worktreeKey,
  worktreePathMappings,
  worktreeRootsOf,
  worktreeWorkDir,
  type WorktreePathMapping,
} from './worktree-paths'
import {
  applyStepSessionRemovedOrArchived,
  findMissingLaneWorktrees,
  reconcileAbandonedRoundsInEngine,
  reconcileBootLocalRound,
  repairMissingLaneWorktree,
  resumeStuckRoundState,
  type ReconcileRoundHost,
} from './reconcile'
import {
  canResumeStuckRoundInSession,
  canTakeOverStuckRound,
  dropRepeatedRounds,
  firstLine,
  heldAtStart,
  holdWaitingEntriesAtStart,
  inboxSessionIdsOf,
  isInteractiveStep,
  isPathsStuck,
  isPickStuck,
  isReportStuck,
  isTransientBusyError,
  refusedBefore,
  roundInboxSessionIds,
  samePick,
  unblockWaiting,
} from './round-state'
import { canPinStep, heldWorking, LIVE, needsOf, summaryOf, viewOf, WORKING } from './views'
import {
  canUserWakeStuckRemoteRound,
  evaluateRemoteInspectHold,
  isUserHeldRound,
  recordRemoteUserTurnHandled,
  resumableRetryMessage,
  settleOwnTurnEnd,
  settleUserTurnEnd,
} from './user-hold'

/** Refused picks in a row before the task waits for the user. */
export const MAX_PICK_REFUSALS = 3

/** Per-file and total UTF-8 byte caps when embedding coordinator attachments for a remote step. */
const REMOTE_ATTACHMENT_MAX_BYTES = 64 * 1024
const REMOTE_ATTACHMENT_TOTAL_BYTES = 128 * 1024

/** What the engine asks of the session manager for a step's session. */
export interface TaskStepStart {
  agentId: AgentId
  projectPath: string
  worktree: WorktreeRecord | null
  /** The worktree is new, so the session prepares it before its first message. */
  prepare: boolean
  options: Record<string, string | boolean>
  /** Optional explicit model provider override (or null for official). */
  provider?: SessionProviderView | null
  /** Task-level permission policy resolved at task start, applied safely to this step's harness. */
  permission?: TaskPermissionPolicy | null
  prompt: string
  /** Fallback first prompt when the session attaches without Kettu's MCP server. */
  fallbackPrompt?: string
  title: string | null
  task: SessionTaskRef
  /** The step's role, by its reference; its session is given the role's instructions. */
  role?: string
  /** Optional relative file/folder allowlist constraining edits inside this step session. */
  allowedPaths?: string[]
}

/** How a Kettu-originated prompt to a step session was handled. */
export type StepSendDelivery = 'sent' | 'steered' | 'queued' | 'dropped'

export interface StepSendOptions {
  /** Wake an active turn blocked only in an interruptible wait (such as clock.sleep). */
  wakeInterruptible?: boolean
  /**
   * Called as a queued prompt leaves the queue; the agent gets the prompt once it resolves, and
   * not when it rejects. Called again when the prompt went back to the queue meanwhile.
   */
  beforeDelivery?: () => Promise<void>
  /** Called once a queued prompt is actually delivered (sent or steered) into the session. */
  onDelivered?: () => void
  /** Called if a queued prompt is dropped or removed before delivery. */
  onDropped?: () => void
}

export interface TaskSessions {
  createStep(params: TaskStepStart): Promise<SessionSummary>
  /**
   * Sends a message from Kettu, or queues it while the session works; a queued one goes out only
   * if `due`, asked when its turn comes, still says so. Returns how it was delivered when known.
   */
  send(
    sessionId: string,
    text: string,
    due?: () => boolean,
    options?: StepSendOptions,
  ): Promise<StepSendDelivery | void>
  /** Stops the session's turn, if one runs, and its carry-on planned for a plan limit's reset. */
  cancel(sessionId: string): Promise<void>
  /**
   * Withdraws pending requests that outlast a turn (non-blocking requests, or any request left
   * open while idle) so a finished or stopped step cannot stay held or be woken by a stale card.
   */
  withdrawPending(sessionId: string): void
  /** 检查会话在内存中是否仍有活跃的待答请求卡片（用于强对账 round.asking 防止死锁）。 */
  hasPending?(sessionId: string): boolean
  /** Lists live pending permission/question requests for asking reconciliation and diagnostics. */
  pendingRequests?(sessionId: string): readonly PendingSessionRequest[]
  delete(sessionId: string): Promise<void>
  has(sessionId: string): boolean
  /** Current session summary for reconciling archived, failed, or removed-worktree rounds. */
  summary?(sessionId: string): SessionSummary | null
  /** Whether a step session lacks Kettu MCP and reports via a fenced JSON block. */
  usesStructuredReport?(sessionId: string): boolean
  /** Updates structured workflow step metadata (dynamic title, task title, round) on the session. */
  updateTaskMeta?(
    sessionId: string,
    patch: Partial<
      Pick<SessionTaskRef, 'taskTitle' | 'generatedTitle' | 'titleLocked' | 'round' | 'outside'>
    >,
  ): void
}

export interface TaskWorktrees extends TaskWorktreeRemoval {
  create(
    projectPath: string,
    request: { base: string; branch?: string; repositories?: string[]; text: string },
    first?: Pick<TaskStart, 'agentId' | 'options'>,
  ): Promise<WorktreeRecord>
}

export type WrittenDocument =
  | { ok: true; version: number; title: string }
  | { ok: false; why: 'not_found' | 'not_document' | 'not_written' }

export interface TaskDocuments {
  /** The document artifact, when `sessionId` wrote a version of it at or after `since`. */
  written(artifactId: string, sessionId: string, since: number): Promise<WrittenDocument>
  /** The open comments on it, for a review sent back. */
  openComments(artifactId: string): Promise<string[]>
  /** 将远端步骤回报的 Markdown 文档落盘为本机 document artifact，供审阅与后续步骤引用。 */
  createFromRemote?(params: {
    projectPath: string
    sessionId: string
    title: string
    content: string
    note?: string
  }): Promise<{ artifactId: string; version: number; title: string }>
}

/** Minimal dependency interface for TaskEngine to reuse the cross-host dispatch bridge. */
export interface TaskRemoteBridge {
  selfHostId(): string
  selfHostName(): string
  call(call: HostBridgeCall): Promise<HostBridgeAnswer>
  onEventsNeeded?(needed: boolean): void
  /** Optional timeout override (ms) for `list_targets` refreshes. */
  targetsTimeoutMs?: number
  /** Optional timeout override (ms) for other remote step bridge calls. */
  callTimeoutMs?: number
  /** Optional timed retry schedule (ms) for connected-but-failing deferred remote stops. */
  stopRetryDelaysMs?: readonly number[]
}

/** A step of a task as its start and its end are told: no note, report or text of the task. */
export interface TaskStepEvent {
  taskId: string
  title: string
  workflowName: string
  projectPath: string
  stepId: string
  stepName: string
  /** The round of the step, from 1. */
  round: number
  agentId: AgentId | null
  /** The outcome the step ended with; null for a step that started or was sent back. */
  outcome: string | null
}

export interface TaskEvents {
  /** A step started working, or ended: its outcome was followed or the person sent it back. */
  step?(event: 'started' | 'ended', info: TaskStepEvent): void
  changed(view: TaskView): void
  removed(taskId: string): void
  /** The task starts to need the user, or it ended or was cancelled. */
  attention(task: TaskSummary, kind: 'needs-you' | 'ended'): void
  /**
   * The task ended, done, dropped or cancelled, as it stands then; `written` when it ran on a
   * workflow an agent wrote for it alone, `answered` when the agent of the conversation it started
   * from ended it itself and has that state as its tool's answer.
   */
  ended?(view: TaskView, written: boolean, answered: boolean): void
  /** 工作流步骤会话完成绑定时触发，用于向已连接的 MCP 会话推送工具列表更新通知。 */
  sessionBound?(sessionId: string): void
}

export interface TaskAttachments {
  /** Validates an uploaded host attachment id and materializes it into a durable readable file path. */
  materialize(attachmentId: string): Promise<MaterializedStepAttachment>
  /** Releases draft attachment records once the task has persisted their materialized paths. */
  release?(ids: readonly string[]): Promise<void>
  /**
   * Reads bounded UTF-8 text from an uploaded attachment already materialized inside this host's
   * sent folder, for forwarding into remote workflow steps that cannot read the coordinator's disk.
   */
  readRemoteText?(attachment: StepInputAttachment, maxBytes: number): Promise<string | null>
}

export interface TaskEngineDeps {
  store: {
    put(task: TaskRecord): Promise<null>
    all(): Promise<TaskRecord[]>
    remove(taskId: string): Promise<null>
  }
  library: WorkflowLibrary
  sessions: TaskSessions
  /** Writes a suggested task title, with the source session as its fallback when provided. */
  titleTask(
    sessionId: string | null,
    text: string,
    language?: string,
    preferred?: { agentId: AgentId; model?: string | null },
  ): Promise<string | null>
  /** Writes a concise dynamic suffix title for a workflow step round (without prefix). */
  titleStep?(params: {
    sessionId?: string | null
    agentId: AgentId
    model?: string | null
    stepName: string
    summary: string
    language?: string
  }): Promise<string | null>
  /** Null on a host that makes no worktrees: every step works in the project folder. */
  worktrees: TaskWorktrees | null
  git: TaskGit
  documents: TaskDocuments
  /** The canonical folder of a project, which must exist. */
  resolveProject(projectPath: string): Promise<string>
  /** The host's agents as picks are checked against them. */
  agents(): WorkflowAgent[]
  /** Whether someone else's text set off a session's last turn, for a task stored without it. */
  fromOutside?(sessionId: string): boolean
  /** Probes an agent's options on demand when a pick names a model before its cache is populated. */
  readAgentOptions?(agentId: AgentId): Promise<void>
  /** The option values that start an agent's session with a pick's model and effort. */
  optionsOf(pick: StepPick): Record<string, string | boolean>
  /** The pick the tray's option values stand for. */
  pickOf(agentId: AgentId, options: Record<string, string | boolean>): StepPick
  /** Agent currently running the originating session when a task starts from one. */
  sourceAgent?(sessionId: string): Promise<AgentId | null> | AgentId | null
  /**
   * The model and reasoning-effort options inherited from the source session when a task starts
   * from one, already checked for compatibility with `agentId`.
   */
  sourceOptions?(
    sessionId: string,
    agentId: AgentId,
  ): Promise<Record<string, string | boolean>> | Record<string, string | boolean>
  /** Effective permission policy captured from the originating session when a task starts from one. */
  sourcePermission?(
    sessionId: string,
  ): Promise<TaskPermissionPolicy | null> | TaskPermissionPolicy | null
  /** Default permission policy from Settings > Harness > New session mode when no parent mode applies. */
  defaultPermission?(
    agentId: AgentId,
  ): Promise<TaskPermissionPolicy | null> | TaskPermissionPolicy | null
  /** What a role, by its reference, suggests; null when no role has it. */
  roleHint?(ref: string): Promise<RoleHint | null>
  /** This computer's roles, to tell before a start which ones its steps name are missing. */
  roles?(): Promise<KettuRole[]>
  events: TaskEvents
  /** Optional non-blocking Agent inbox callbacks to resolve or clean up task/step cards. */
  agentInbox?: {
    resolveOpenForTask(
      taskId: string,
      sessionIds: readonly string[],
      options?: ResolveAgentInboxOptions,
    ): void
    resolveOpenForSessions?(sessionIds: readonly string[], options?: ResolveAgentInboxOptions): void
    removeForTask?(taskId: string): void
  }
  /** Step sessions working at once across every task, as the user set it. */
  workingLimit?(): number
  /** Host-level default agent strategy for workflow steps without an explicit pin or role. */
  defaultStepAgent?(): WorkflowDefaultStepAgent
  /** The pull requests the sessions opened or found on their branches, as URLs. */
  pullRequests?(sessionIds: readonly string[]): string[]
  /** Whether a file or folder a report hands over is there. */
  exists?(path: string): Promise<boolean>
  /** Optional host attachment store bridge for step input / retrigger `attachmentId` resolution. */
  attachments?: TaskAttachments
  /** 可选：跨主机步骤调度桥（接入主进程 HostSessions 或 Daemon 主机连接池）。 */
  remote?: TaskRemoteBridge
  log: LogFn
  now?(): number
  random?(): string
  /** Optional upper bound (ms) between wall-clock duration breaker checks; defaults to 60s. */
  breakerTimerMaxStepMs?: number
}

/** 工作流步骤上报的默认服务端执行期限（毫秒），远低于客户端 3 分钟超时。 */
export const DEFAULT_REPORT_TIMEOUT_MS = 30_000

/** `report_step` 执行生命周期中的关键阶段，用于诊断日志与超时归因。 */
export type ReportStage =
  'preflight' | 'verify_document' | 'verify_deliverables' | 'lock_wait' | 'commit'

export type ReportAbortCode = 'timeout' | 'cancelled'

/** 工作流步骤上报因服务端期限到期或外部取消信号中止时抛出的错误。 */
export class ReportAbortError extends Error {
  constructor(
    readonly code: ReportAbortCode,
    readonly stage: ReportStage,
    message: string,
  ) {
    super(message)
    this.name = 'ReportAbortError'
  }
}

export interface ReportOptions {
  /** 外部取消信号（来自 MCP 请求取消、会话关闭或客户端断连）。 */
  signal?: AbortSignal
  /** 服务端执行期限（毫秒），默认 `DEFAULT_REPORT_TIMEOUT_MS`。 */
  timeoutMs?: number
}

export interface ReportInput {
  outcome: string | null
  note: string | null
  artifactId: string | null
  /** Files, by a path absolute or from the step's folder, and links it hands over. */
  deliverables?: StepDeliverable[] | null
  /** What the step asks the user, in place of a report. */
  question?: string | null
}

export interface ReportResult {
  accepted: boolean
  checks: CheckLine<ReportCheck>[]
  next: CheckNext
  /** What the agent picks from, when it must pick who does the next steps. */
  facts: PickFacts | null
}

export interface PickResult {
  accepted: boolean
  checks: { step: string; lines: CheckLine<PickCheck>[] }[]
  next: CheckNext
}

/** A used-up plan limit stopped the session's last turn; it carries on at `continuesAt`, if ever. */
export interface StepLimit {
  continuesAt: number | null
  continuePaused?: ContinuePausedInfo
  limitResetsAt?: number | null
}

/** How a step session's hooks reach the engine; set once it exists. */
export interface TaskSessionHooks {
  /** The step's session exists, before anything is sent. */
  sessionCreated(sessionId: string, ref: SessionTaskRef): void
  /**
   * A turn of the session started; `byUser` when the user's own message started it rather than
   * Kettu or a card answer.
   */
  turnStarted(sessionId: string, turn: { byUser: boolean; text?: string | null }): void
  /**
   * A turn of the session ended; `byUser` when the user's own message started it, `cancelled` when
   * the turn was explicitly stopped rather than interrupted for a queued send-now message,
   * `cancelledByUser` when the user pressed Stop/Esc, `userText` for the latest own-user prompt,
   * `limit` when a used-up plan limit stopped it, `output` carries the turn reply text for
   * structured reports.
   */
  turnEnded(
    sessionId: string,
    turn: {
      byUser: boolean
      /** 该回合是否因手动或外部取消而结束（且非队列抢占续发）。 */
      cancelled?: boolean
      /** True when the user explicitly stopped this turn (Stop / Esc) rather than a system abort. */
      cancelledByUser?: boolean
      /** Latest own-user message text for this turn (started or joined), used for stop intent. */
      userText?: string | null
      /** 该回合是否因异常报错、进程崩溃或上下文溢出等真实错误中止。 */
      error?: string | null
      /** True when the step session finished a turn without connecting to Kettu MCP and fell back to stdio. */
      mcpDisconnected?: boolean
      limit?: StepLimit | null
      output?: string | null
      structuredReport?: boolean
    },
  ): void
  /**
   * What the session's last turn ended on changed after it ended: a plan limit turned out to stop
   * it, its carry-on moved or was dropped, or, with null, another turn started.
   */
  turnLimit(sessionId: string, limit: StepLimit | null): void
  /** The user's own message went into the turn that runs. */
  userJoined?(sessionId: string, text?: string | null): void
  /** A request waits for the user in the session, or the last was answered. */
  waiting(sessionId: string, waiting: boolean): void
  /** 步骤会话通过接手切换为新 Agent 时触发，同步更新轮次执行者。 */
  sessionAgentChanged?(
    sessionId: string,
    agentId: AgentId,
    options: Record<string, string | boolean>,
  ): void
  sessionGone(sessionId: string): void
  /** Called when a step session is archived so active rounds settle cleanly out of running. */
  sessionArchived?(sessionId: string): void
  /** Reconciles local working/picking rounds against archived/failed sessions and missing worktrees. */
  reconcileAbandonedRounds?(): Promise<void>
  /** The session works for its step now, so its requests are answered in the step's scope. */
  working(sessionId: string): boolean
  /** Whether an automatic plan-limit account handoff to `(agentId, model)` stays inside this step's Auto pool. */
  allowsAutoFallback?(sessionId: string, agentId: AgentId, model: string): boolean
  /** Called when the user manually renames a step session, locking its dynamic title suffix. */
  stepRenamed?(sessionId: string, title: string | null): void
}

export interface TaskSessionHooksRef {
  current: TaskSessionHooks | null
}

const MAIN = 'main'
/** Remote target snapshot cache TTL (ms), refreshed on expiry or host events. */
const REMOTE_TARGETS_TTL_MS = 30_000
/** Bound remote target discovery so slow or stalled bridges fall back to local state. */
const REMOTE_TARGETS_TIMEOUT_MS = 5_000
/** Bound remote inspection/control calls so a stalled bridge cannot wedge reconciliation. */
const REMOTE_CALL_TIMEOUT_MS = 15_000
/** Bound remote session launch calls, allowing a connecting host time to open. */
const REMOTE_LAUNCH_TIMEOUT_MS = 30_000
/** Longer than a paired computer gives itself to record or compare a step's files. */
const REMOTE_PATHS_TIMEOUT_MS = STEP_PATHS_TIMEOUT_MS + 30_000

/** 锁外只读校验最多重检次数（防止极端并发下锁外快照失效导致在锁内等待只读 I/O）。 */
const MAX_REPORT_VERIFY_ATTEMPTS = 3

interface RemoteRoundRuntime {
  sawActive: boolean
  baseLastTurnAt: number | null
  inspecting: boolean
  /** The host came back while the round was being inspected, so what fails then runs again. */
  again?: boolean
  sendToken?: number
}

interface PrecheckedDeliverable {
  item: StepDeliverable
  path: string | null
  exists: boolean
}

interface PrecheckedReport {
  document?: {
    artifactId: string
    since: number
    written: WrittenDocument
  }
  deliverables?: {
    baseFolder: string
    items: PrecheckedDeliverable[]
  }
  uncommitted?: {
    key: string
    left: string[]
    error: string | null
  }
  outside?: OutsideFiles
}

/** The files a step changed outside its `allowed_paths`, or why they could not be told. */
interface OutsideFiles {
  files: string[]
  /** Further files a paired computer counted but did not list. */
  more?: number
  error: string | null
}

interface RemoteOutsideFiles extends OutsideFiles {
  /** The paired computer could not be reached. */
  offline: boolean
}

interface ReportMetrics {
  docVerifyMs: number
  filesVerifyMs: number
  gitVerifyMs: number
  lockWaitMs: number
  commitMs: number
  attempts: number
}

interface ReportDeadline {
  readonly timeoutMs: number
  readonly signal: AbortSignal
  readonly aborted: boolean
  readonly code: ReportAbortCode | null
  abortByClose(): void
  throwIfAborted(stage: ReportStage): void
  race<T>(promise: Promise<T>, stage: ReportStage | (() => ReportStage)): Promise<T>
  dispose(): void
}

function reportAbortMessage(code: ReportAbortCode, stage: ReportStage, timeoutMs: number): string {
  if (code === 'cancelled') {
    if (stage === 'commit') {
      return 'report_step was cancelled while committing the step report. Check the step status before retrying.'
    }
    return `report_step was cancelled during ${stage}; the report was not committed.`
  }
  switch (stage) {
    case 'lock_wait':
      return `report_step timed out after ${timeoutMs}ms while waiting for the workflow engine lock. The report was not committed; please retry report_step.`
    case 'verify_document':
      return `report_step timed out after ${timeoutMs}ms while verifying the document artifact. The report was not committed; please retry report_step.`
    case 'verify_deliverables':
      return `report_step timed out after ${timeoutMs}ms while checking deliverable files. The report was not committed; please retry report_step.`
    case 'commit':
      return `report_step timed out after ${timeoutMs}ms while committing the step report. Please retry or check the step status.`
    default:
      return `report_step timed out after ${timeoutMs}ms before validation started. The report was not committed; please retry report_step.`
  }
}

/** 创建带服务端超时与外部取消信号联动的可释放 deadline 上下文。 */
function createReportDeadline(options?: ReportOptions): ReportDeadline {
  const timeoutMs =
    options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? Math.floor(options.timeoutMs)
      : DEFAULT_REPORT_TIMEOUT_MS
  const controller = new AbortController()
  let abortCode: ReportAbortCode | null = null
  const trigger = (code: ReportAbortCode, reason: Error) => {
    if (abortCode !== null) return
    abortCode = code
    if (!controller.signal.aborted) controller.abort(reason)
  }
  const external = options?.signal
  const onExternalAbort = () => trigger('cancelled', new Error('Report cancelled'))
  if (external) {
    if (external.aborted) onExternalAbort()
    else external.addEventListener('abort', onExternalAbort, { once: true })
  }
  const timer =
    abortCode === null
      ? setTimeout(() => trigger('timeout', new Error('Report timed out')), timeoutMs)
      : null
  timer?.unref?.()

  const buildError = (stage: ReportStage): ReportAbortError => {
    const code = abortCode ?? 'cancelled'
    return new ReportAbortError(code, stage, reportAbortMessage(code, stage, timeoutMs))
  }

  return {
    timeoutMs,
    signal: controller.signal,
    get aborted(): boolean {
      return controller.signal.aborted
    },
    get code(): ReportAbortCode | null {
      return abortCode
    },
    abortByClose(): void {
      trigger('cancelled', new Error('Workflow engine closed'))
    },
    throwIfAborted(stage: ReportStage): void {
      if (controller.signal.aborted) throw buildError(stage)
    },
    async race<T>(promise: Promise<T>, stage: ReportStage | (() => ReportStage)): Promise<T> {
      const resolveStage = () => (typeof stage === 'function' ? stage() : stage)
      if (controller.signal.aborted) {
        // 避免丢弃的慢 Promise 后续 reject 触发未处理异常。
        promise.catch(() => {})
        throw buildError(resolveStage())
      }
      promise.catch(() => {})
      return await new Promise<T>((resolve, reject) => {
        let settled = false
        const onAbort = () => {
          if (settled) return
          settled = true
          reject(buildError(resolveStage()))
        }
        controller.signal.addEventListener('abort', onAbort, { once: true })
        promise.then(
          (value) => {
            if (settled) return
            settled = true
            controller.signal.removeEventListener('abort', onAbort)
            resolve(value)
          },
          (error: unknown) => {
            if (settled) return
            settled = true
            controller.signal.removeEventListener('abort', onAbort)
            reject(error)
          },
        )
      })
    },
    dispose(): void {
      if (timer !== null) clearTimeout(timer)
      if (external) external.removeEventListener('abort', onExternalAbort)
    },
  }
}

async function pathExists(file: string): Promise<boolean> {
  try {
    await stat(file)
    return true
  } catch {
    return false
  }
}

export class TaskEngine implements TaskSessionHooks {
  private readonly tasks = new Map<string, TaskRecord>()
  /** Rounds by their session. */
  private readonly bySession = new Map<string, { taskId: string; roundId: string }>()
  /** 远端步骤轮次按 `${hostId}:${sessionId}` 索引，与本机会话彻底隔离。 */
  private readonly byRemoteSession = new Map<string, { taskId: string; roundId: string }>()
  /** 活跃远端轮次的运行时状态，用于防止复用会话时将旧回复误判为新回合完结。 */
  private readonly remoteRuntime = new Map<string, RemoteRoundRuntime>()
  private nextRemoteSendToken = 0
  private remoteTargets: HostBridgeTarget[] = []
  private remoteTargetsFetchedAt = 0
  private remoteTargetsInFlight: Promise<boolean> | null = null
  private remoteEventsNeeded = false
  private remoteDeferred = false
  private pendingBootRemoteRefresh = false
  private pendingBootReconcile: { taskId: string; roundId: string }[] = []
  /** Remote rounds marked stuck because their host was unreachable on boot; auto-recovered on reconnect. */
  private readonly interruptedRemoteOnBoot = new Set<string>()
  /** Cancel callbacks for in-flight bounded remote bridge calls, drained on close(). */
  private readonly pendingRemoteCalls = new Set<() => void>()
  /** 在途 report_step 调用的取消句柄集合，引擎关闭时统一中止。 */
  private readonly activeReports = new Set<() => void>()
  /**
   * Rounds whose non-user turn ended while an unanswered question/request was open, so the usual
   * reminder or stuck handling was paused until the user replies or dismisses the question.
   */
  private readonly pausedByQuestion = new Set<string>()
  /** Rounds whose running turn took the user's answer to what they asked. */
  private readonly answering = new Set<string>()
  /** Rounds where the user joined the running turn, mapped to their latest message text. */
  private readonly userJoinedTurn = new Map<string, string | null>()
  /** Latest own-user prompt text for a running user-initiated turn, keyed by round id. */
  private readonly turnUserText = new Map<string, string | null>()
  /**
   * Rounds that were stuck waiting for a report or picks and were reopened by a user turn in
   * their step session.
   */
  private readonly resumedFromStuck = new Map<
    string,
    { reason: StuckReason; detail: string | null }
  >()
  /**
   * Reused-session rounds whose start prompt is queued behind real active work in that session
   * and has not been delivered yet. Kept in `queued` state without being re-launched by `pump()`.
   */
  private readonly pendingDispatch = new Set<string>()
  /**
   * Rounds whose queued start prompt was just delivered and are transitioning to `working` inside
   * the engine lock, so synchronous `working()` checks recognize them immediately without racing
   * ahead of a prior turn's queued `turnEnded` callback.
   */
  private readonly deliveredDispatch = new Set<string>()
  private readonly deferredChecks = new Set<NodeJS.Immediate>()
  /** Round ids currently generating an async dynamic step title. */
  private readonly stepTitleInFlight = new Set<string>()
  /** In-flight store.put writes per task id, drained before store.remove during deletion. */
  private readonly pendingSaves = new Map<string, Promise<void>>()
  /** Per-worktree single-flight merge queue; never nests `this.locked()`. */
  private readonly worktreeMergeLocks = new Map<string, Promise<void>>()
  private readonly branches: BranchWorktrees
  private readonly remoteStops: RemoteStopManager
  private readonly changes: FlowChanges
  /** Aborted when `close()` runs so in-flight git commands exit cleanly. */
  private readonly closeController = new AbortController()
  private chain: Promise<unknown> = Promise.resolve()
  /** Whether the change that holds the lock answers with the state after it. */
  private endAnswered = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private breakerTimer: ReturnType<typeof setTimeout> | null = null
  private closed = false
  private readonly now: () => number
  private readonly random: () => string
  private readonly exists: (path: string) => Promise<boolean>

  constructor(private readonly deps: TaskEngineDeps) {
    this.branches = new BranchWorktrees({
      worktrees: () => deps.worktrees ?? null,
      tasks: this.tasks,
      locked: (run) => this.locked(run),
      save: (task) => this.save(task),
      log: (level, message) => deps.log(level, message),
    })
    this.remoteStops = new RemoteStopManager({
      tasks: this.tasks,
      isClosed: () => this.closed,
      hasRemote: () => Boolean(this.deps.remote),
      selfHostId: () => this.deps.remote?.selfHostId() ?? '',
      now: () => this.now(),
      locked: (run) => this.locked(run),
      save: (task) => this.save(task),
      syncRemoteEvents: () => this.syncRemoteEvents(),
      callRemote: (call, ms) => this.callRemote(call, ms),
      timeoutMs: () => this.remoteCallTimeoutMs(),
      ...(deps.remote?.stopRetryDelaysMs ? { retryDelaysMs: deps.remote.stopRetryDelaysMs } : {}),
      log: (level, message) => deps.log(level, message),
    })
    this.changes = new FlowChanges({
      locked: (run, options) =>
        this.locked(options?.answered ? () => this.withEndAnswered(run) : run),
      task: (taskId) => this.task(taskId),
      view: (task) => this.view(task),
      now: () => this.now(),
      closed: () => this.closed,
      log: (level, message) => deps.log(level, message),
      hasSession: (sessionId) => deps.sessions.has(sessionId),
      save: (task) => this.save(task),
      pump: () => this.pump(),
      advance: (task) => this.advance(task),
      activate: (task, stepId, lane, extra) => this.activate(task, stepId, lane, extra),
      joinReady: (task, stepId) => this.joinReady(task, stepId),
      laneOfJoin: (task, arrivals) => this.laneOfJoin(task, arrivals),
      isUnder: (task, laneId, ancestorId) => this.isDescendantLane(task, laneId, ancestorId),
      split: (task, laneId, targets) => this.split(task, laneId, targets),
      stopRound: (task, round) => this.stopRound(task, round),
      stopSession: (task, round) => this.stopRoundSession(task, round),
      stopFrom: (task, target, except, keep) => this.stopFrom(task, target, except, keep),
      afterReport: (task, round) => this.afterReport(task, round, false),
      follow: (task, round) => this.follow(task, round),
      settle: (task, round) => this.settle(task, round),
      end: (task, from, end) => this.end(task, from, end),
      finish: (task, end) => this.finish(task, end),
      git: deps.git,
      signal: this.closeController.signal,
      mergeLock: (worktree, run) => this.withWorktreeMergeLock(worktreeKey(worktree), run),
      relocate: (task, source, into) =>
        this.relocateMergedDeliverables(task, source, into, this.closeController.signal),
    })
    this.now = deps.now ?? Date.now
    this.random = deps.random ?? (() => randomBytes(6).toString('hex'))
    this.exists = deps.exists ?? pathExists
  }

  // Loading and the lock every change takes.

  async load(options?: { deferRemote?: boolean; hold?: boolean }): Promise<void> {
    const tasks = await this.deps.store.all()
    let hasRemoteWork = false
    for (const task of tasks) {
      this.tasks.set(task.id, task)
      for (const round of task.rounds) {
        if (round.sessionId) {
          if (round.hostId) {
            this.byRemoteSession.set(remoteSessionKey(round.hostId, round.sessionId), {
              taskId: task.id,
              roundId: round.id,
            })
          } else {
            this.bySession.set(round.sessionId, { taskId: task.id, roundId: round.id })
          }
        }
      }
      if (
        (task.status === 'running' && this.taskUsesRemote(task)) ||
        Boolean(task.pendingRemoteStops?.length)
      ) {
        hasRemoteWork = true
      }
    }
    this.remoteDeferred = options?.deferRemote === true
    const missingWorktrees = await findMissingLaneWorktrees(
      this.tasks.values(),
      this.deps.worktrees,
    )
    const toReconcile: { taskId: string; roundId: string }[] = []
    await this.locked(async () => {
      const reconcileHost = this.reconcileHost()
      for (const task of this.tasks.values()) {
        let changed = dropRepeatedRounds(task)
        if (task.outside === undefined && this.settleOrigin(task)) changed = true
        if (task.status !== 'running') {
          if (changed) this.save(task)
          continue
        }
        // Check elapsed duration limits before resuming or reconciling in-flight rounds on boot.
        if (this.checkDurationBreaker(task)) changed = true
        if (
          recoverStrandedEnding(
            task,
            (stepId) => isInteractiveStep(task, stepId),
            (round, reason, detail) => this.stick(round, reason, detail),
          )
        ) {
          changed = true
        }
        for (const round of task.rounds) {
          if (round.asking) {
            // Pending permission/question cards live in memory and do not survive a restart.
            round.asking = false
            changed = true
          }
          // Tasks paused by a tripped circuit breaker stay safely paused across restarts.
          if (task.circuitBreaker?.tripped || round.pausedByCircuitBreaker) continue
          if (round.state === 'working' || round.state === 'picking') {
            if (!round.limited) {
              const endMergeBoot = syncUserEndMergeOnBoot(
                task,
                round,
                isInteractiveStep(task, round.stepId),
              )
              if (endMergeBoot.handled) {
                if (endMergeBoot.changed) changed = true
                continue
              }
            }
            if (
              !round.hostId &&
              reconcileBootLocalRound(reconcileHost, task, round, {
                sessions: this.deps.sessions,
                missingWorktrees,
                onlyFatal: options?.hold === true,
                checkMissingSession: options?.hold === true,
              })
            ) {
              changed = true
              continue
            }
          }
          const held = options?.hold ? heldAtStart(round) : null
          if (held) {
            this.stick(round, held, t('tasks.heldAtStart'))
            changed = true
          } else if (round.state === 'starting') {
            // Its session may not have been made before the restart; make it again.
            round.state = 'queued'
            changed = true
          } else if (round.state === 'working' || round.state === 'picking') {
            if (round.limited) continue
            if (!round.sessionId) {
              this.stick(
                round,
                'start_failed',
                'Interrupted by a restart before the step session was recorded.',
              )
              changed = true
            } else if (round.hostId) {
              if (round.heldByUser) continue
              if (!this.deps.remote) {
                this.stick(
                  round,
                  'start_failed',
                  'Cross-host bridge is not available on this host.',
                )
                changed = true
              } else {
                // Remote step may still be running on target host; reconcile asynchronously after boot.
                this.remoteRuntime.set(round.id, {
                  sawActive: true,
                  baseLastTurnAt: null,
                  inspecting: false,
                })
                toReconcile.push({ taskId: task.id, roundId: round.id })
              }
            } else {
              const interactiveWorking =
                round.state === 'working' && isInteractiveStep(task, round.stepId)
              if (
                round.question ||
                round.heldByUser ||
                (interactiveWorking && round.awaitingUser === true)
              ) {
                if (!this.deps.sessions.has(round.sessionId)) {
                  this.bySession.delete(round.sessionId)
                  round.sessionId = null
                  this.stick(round, 'session_gone', null)
                  changed = true
                }
                continue
              }
              round.reminded = false
              const owed =
                round.state === 'picking' && round.picks
                  ? round.picks.needed.filter((id) => !round.picks!.made.includes(id))
                  : null
              void this.resumeLocalRound(
                task.id,
                round.id,
                round.sessionId,
                round.structuredReport
                  ? structuredResumePrompt(interactiveWorking)
                  : resumePrompt(owed, interactiveWorking),
              )
            }
          }
        }
        const held = (id: string) => !isLeftOut(task, id) && this.joinReady(task, id)
        if (options?.hold && holdWaitingEntriesAtStart(task, held)) changed = true
        // Passing may work in Git, so the start does not wait for it.
        if (task.skipped?.length) this.changes.passSoon(task, options?.hold)
        if (changed) this.save(task)
      }
      this.syncRemoteEvents()
      this.pump()
      this.armBreakerTimer()
    })
    this.pendingBootRemoteRefresh = hasRemoteWork
    this.pendingBootReconcile = toReconcile
    // Reads the disk, which may be slow, so the start does not wait for it.
    void this.branches.reconcile().catch((error: unknown) => {
      this.deps.log('warn', `Could not check the tasks' worktrees: ${(error as Error).message}`)
    })
    if (!this.remoteDeferred) {
      this.startRemote()
    }
  }

  /**
   * Marks a task stored before 0.1.97 from the session it started from, which tells as well as
   * anything still can; a task that ended may be opened again. True when the record is to be saved.
   */
  private settleOrigin(task: TaskRecord): boolean {
    task.outside = task.from !== null && this.deps.fromOutside?.(task.from.sessionId) === true
    if (!task.outside) return task.status === 'running'
    for (const round of task.rounds) {
      if (round.sessionId && !round.hostId) {
        this.deps.sessions.updateTaskMeta?.(round.sessionId, { outside: true })
      }
    }
    return true
  }

  /**
   * Starts deferred remote target discovery, queued remote launches, and boot reconciliation.
   * Called after `host:ready` so startup never awaits cross-host IPC.
   */
  startRemote(): void {
    const wasDeferred = this.remoteDeferred
    this.remoteDeferred = false
    if (this.closed) return
    const needsRefresh = this.pendingBootRemoteRefresh
    this.pendingBootRemoteRefresh = false
    const toReconcile = this.pendingBootReconcile.splice(0)
    if (wasDeferred) {
      void this.locked(() => this.pump())
    }
    if (needsRefresh) {
      void this.refreshRemoteTargets(true).then((refreshed) => {
        if (refreshed && !this.closed) this.recheck()
      })
    }
    for (const item of toReconcile) {
      void this.reconcileRemoteRound(item.taskId, item.roundId, { onStartup: true })
    }
    void this.remoteStops.flush()
  }

  close(): void {
    this.closed = true
    if (!this.closeController.signal.aborted) {
      this.closeController.abort(new Error('Workflow engine closed'))
    }
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.breakerTimer) clearTimeout(this.breakerTimer)
    this.breakerTimer = null
    this.remoteStops.close()
    for (const handle of this.deferredChecks) clearImmediate(handle)
    this.deferredChecks.clear()
    this.remoteRuntime.clear()
    this.interruptedRemoteOnBoot.clear()
    this.pendingBootRemoteRefresh = false
    this.pendingBootReconcile = []
    for (const cancel of [...this.pendingRemoteCalls]) cancel()
    this.pendingRemoteCalls.clear()
    for (const cancel of [...this.activeReports]) cancel()
    this.activeReports.clear()
    this.pendingSaves.clear()
    this.stepTitleInFlight.clear()
    if (this.remoteEventsNeeded) {
      this.remoteEventsNeeded = false
      this.deps.remote?.onEventsNeeded?.(false)
    }
  }

  /**
   * Points tasks' picks at the new ids of a provider and its models. An id of another computer
   * names its own providers, so steps that run there stay as they are.
   */
  moveProvider({ fromId, toId, models }: ProviderMoved): Promise<void> {
    return this.locked(() => {
      for (const task of this.tasks.values()) {
        let moved = false
        // In place: a step that is starting holds on to these objects.
        const repoint = (target: object | null | undefined): void => {
          if (!target || ('host' in target && target.host)) return
          const next = moveProviderRefs(target, fromId, toId, models)
          if (next === target) return
          Object.assign(target, next)
          moved = true
        }
        const { stepModel } = task
        repoint(task.first)
        repoint(task.origin)
        if (stepModel?.mode === 'auto') stepModel.pool?.forEach(repoint)
        else repoint(stepModel?.pick)
        task.autoPool?.forEach(repoint)
        Object.values(task.pins).forEach(repoint)
        Object.values(task.ahead).forEach((held) => repoint(held.by))
        task.workflow.steps.forEach(repoint)
        for (const round of task.rounds) if (!round.hostId) repoint(round.by)
        if (moved) this.save(task, { touchUpdatedAt: false })
      }
    })
  }

  /** 非重入串行互斥锁：持锁回调内禁止调用并等待任何再次获取该锁的方法，复用逻辑需拆为 `*Unlocked`。 */
  private locked<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => {})
    return run
  }

  /** Runs a change, under the lock, whose caller gets the state after it as the answer. */
  private async withEndAnswered<T>(run: () => Promise<T>): Promise<T> {
    this.endAnswered = true
    try {
      return await run()
    } finally {
      this.endAnswered = false
    }
  }

  /** Serializes mutating git merges per worktree without acquiring `this.locked()` inside `fn`. */
  private async withWorktreeMergeLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.worktreeMergeLocks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const tail = prev.then(() => current)
    this.worktreeMergeLocks.set(key, tail)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (this.worktreeMergeLocks.get(key) === tail) {
        this.worktreeMergeLocks.delete(key)
      }
    }
  }

  private isStartingRound(
    taskId: string,
    roundId: string,
    task: TaskRecord,
    round: RoundRecord,
  ): boolean {
    return (
      !this.closed &&
      this.tasks.get(taskId) === task &&
      task.status === 'running' &&
      !task.circuitBreaker?.tripped &&
      !round.pausedByCircuitBreaker &&
      round.state === 'starting' &&
      this.roundOf(taskId, roundId)?.round === round
    )
  }

  private pauseStartingRoundOnBreaker(task: TaskRecord, round: RoundRecord): void {
    if (
      !this.closed &&
      this.tasks.get(task.id) === task &&
      task.status === 'running' &&
      task.circuitBreaker?.tripped &&
      round.state === 'starting'
    ) {
      round.state = 'working'
      round.pausedByCircuitBreaker = true
      this.save(task)
    }
  }

  private deleteBySessionIfMatch(sessionId: string, taskId: string, roundId: string): void {
    const mapped = this.bySession.get(sessionId)
    if (mapped && mapped.taskId === taskId && mapped.roundId === roundId) {
      this.bySession.delete(sessionId)
    }
  }

  /**
   * 支持超时与取消感知的串行锁排队：若在获得锁前已中止，调用方立刻返回错误，
   * 排在全局队列中的回调轮到执行时直接空转跳过，绝不迟到推进状态机。
   */
  private async lockedCancellable<T>(
    deadline: ReportDeadline,
    fn: () => Promise<T> | T,
  ): Promise<{ value: T; lockWaitMs: number }> {
    deadline.throwIfAborted('lock_wait')
    const waitStart = Date.now()
    let entered = false
    let lockWaitMs = 0
    const queued = this.locked(async () => {
      if (deadline.aborted) return undefined as T
      entered = true
      lockWaitMs = Date.now() - waitStart
      deadline.throwIfAborted('commit')
      return await fn()
    })
    const value = await deadline.race(queued, () => (entered ? 'commit' : 'lock_wait'))
    return { value, lockWaitMs }
  }

  // Reading.

  list(): TaskSummary[] {
    return [...this.tasks.values()].map(summaryOf).sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /**
   * 返回可参与主机实时活动快照（`host:live-activity`）的轻量任务视图：
   * 仅保留未归档且处于运行中，或最近 30 分钟内完成的工作流任务；
   * 直接构建视图不触发 Git PR 扫描，避免历史任务拖慢防抖刷新。
   */
  activityViews(now = this.now()): TaskView[] {
    const cutoff = now - 30 * 60_000
    const out: TaskView[] = []
    for (const task of this.tasks.values()) {
      if (task.archivedAt !== null) continue
      if (task.status === 'cancelled' || task.status === 'dropped') continue
      if (task.status === 'running') {
        out.push(viewOf(task))
        continue
      }
      const endedAt = task.endedAt ?? task.updatedAt
      if (endedAt >= cutoff) {
        out.push(viewOf(task))
      }
    }
    return out
  }

  /** IDs of non-archived, non-cancelled, non-dropped tasks on this host (for follow liveness). */
  activeTaskIds(): string[] {
    const out: string[] = []
    for (const task of this.tasks.values()) {
      if (task.archivedAt !== null) continue
      if (task.status === 'cancelled' || task.status === 'dropped') continue
      out.push(task.id)
    }
    return out
  }

  get(taskId: string): TaskView {
    return this.view(this.task(taskId))
  }

  /** The draft a task that ended done ran on, which an agent wrote for it alone; null otherwise. */
  writtenDraft(taskId: string): string | null {
    const task = this.task(taskId)
    return task.workflowSource === 'agent' && task.status === 'done' ? task.workflowId : null
  }

  /** The drafts tasks ran on, which stay as long as their tasks. */
  draftIds(): Set<string> {
    const ids = new Set<string>()
    for (const task of this.tasks.values())
      if (task.workflowSource === 'agent') ids.add(task.workflowId)
    return ids
  }

  private view(task: TaskRecord): TaskView {
    const sessions = [
      ...new Set(task.rounds.flatMap((r) => (r.sessionId && !r.hostId ? [r.sessionId] : []))),
    ]
    return viewOf(task, this.deps.pullRequests?.(sessions) ?? [])
  }

  /** Whether a step's session waits for the user, whose answer no other session's message is. */
  asksUser(sessionId: string, hostId: string | null): boolean {
    const found = hostId
      ? this.roundOfRemoteSession(hostId, sessionId)
      : this.roundOfSession(sessionId)
    if (found?.task.status !== 'running' || !LIVE.has(found.round.state)) return false
    return found.round.asking || found.round.question !== undefined
  }

  /** Originating session ID of the workflow task owning `sessionId` (local or remote), or null. */
  stepInitiatorSessionId(sessionId: string, hostId?: string | null): string | null {
    const ref = hostId
      ? this.byRemoteSession.get(remoteSessionKey(hostId, sessionId))
      : this.bySession.get(sessionId)
    return ref ? (this.tasks.get(ref.taskId)?.from?.sessionId ?? null) : null
  }

  /** The step a session works for, as its summary names it. */
  refOf(sessionId: string): SessionTaskRef | null {
    const ref = this.bySession.get(sessionId)
    if (!ref) return null
    const task = this.tasks.get(ref.taskId)
    const round = task?.rounds.find((r) => r.id === ref.roundId)
    return task && round ? this.buildStepTaskRef(task, round) : null
  }

  /** Builds structured step metadata stored alongside a step session (immutable prefix + dynamic title). */
  private buildStepTaskRef(task: TaskRecord, round: RoundRecord): SessionTaskRef {
    const step = stepOf(task.workflow, round.stepId)
    const idx = stepIndex(task.workflow, round.stepId)
    const normalizedIdx = idx >= 0 ? idx : 0
    return {
      taskId: task.id,
      stepId: round.stepId,
      roundId: round.id,
      stepIndex: normalizedIdx,
      ...(step?.name.trim() ? { stepName: step.name.trim() } : {}),
      stepPrefix: step ? stepPrefixOf(task.workflow, step.id, task.language) : round.stepId,
      round: round.n,
      workflowShortName: workflowShortName(task.workflow, task.language),
      taskTitle: task.title,
      ...(step ? { stepMode: stepModeOf(step) } : {}),
      generatedTitle: round.generatedTitle ?? null,
      ...(round.titleLocked ? { titleLocked: true } : {}),
      ...(task.outside ? { outside: true as const } : {}),
    }
  }

  /** Whether the turn that started the task was set off by someone else's text. */
  fromOutside(taskId: string): boolean {
    return this.tasks.get(taskId)?.outside === true
  }

  /** Where the task was started: a channel, or the session whose card did; null if unknown here. */
  startOf(taskId: string): SessionStart | null {
    const task = this.tasks.get(taskId)
    if (!task) return null
    return { channel: task.channel === true, from: task.from ? [task.from.sessionId] : [] }
  }

  /** Human-readable fallback title for a workflow step session from task/workflow and step name. */
  private stepFallbackTitle(task: TaskRecord, round: RoundRecord): string | null {
    const step = stepOf(task.workflow, round.stepId)
    return workflowStepFallbackTitle({
      taskTitle: task.title,
      workflowName: task.workflowName,
      workflowShortName: workflowShortName(task.workflow, task.language),
      stepName: step?.name ?? null,
      stepPrefix: step ? stepPrefixOf(task.workflow, step.id, task.language) : round.stepId,
      stepId: round.stepId,
    })
  }

  /** How long the workflow's tasks that ended done took: their count and the middle one. */
  pastRuns(workflowId: string): { runs: number; medianMs: number | null } {
    const took = [...this.tasks.values()]
      .filter((t) => t.workflowId === workflowId && t.status === 'done' && t.endedAt !== null)
      .filter((t) => !t.endedEarly)
      .map((t) => t.endedAt! - t.createdAt)
      .sort((a, b) => a - b)
    if (took.length === 0) return { runs: 0, medianMs: null }
    const mid = Math.floor(took.length / 2)
    const medianMs = took.length % 2 ? took[mid]! : Math.round((took[mid - 1]! + took[mid]!) / 2)
    return { runs: took.length, medianMs }
  }

  /** The MCP servers and Skills a step's session is handed, whoever does the step. */
  toolsOf(ref: SessionTaskRef): StepTools | null {
    const task = this.tasks.get(ref.taskId)
    return task ? (stepOf(task.workflow, ref.stepId)?.tools ?? null) : null
  }

  private task(taskId: string): TaskRecord {
    const task = this.tasks.get(taskId)
    if (!task) throw notFound(t('tasks.notFound'))
    return task
  }

  // Starting.

  /** What `tasks.checkRoles` answers, for a library workflow or the text of one not saved yet. */
  async checkRoles(params: HostParams<'tasks.checkRoles'>): Promise<RoleCheck> {
    const pins = { ...(params.pins ?? {}), ...(params.stepOverrides ?? {}) }
    if ('workflowId' in params) {
      const { id, workflow } = await this.deps.library.resolve(params.workflowId)
      return this.rolesMissing(
        withStepRoles(workflow, params.stepRoles),
        pins,
        this.deps.library.pins(id),
      )
    }
    // Text that does not read has no steps to check; saving it says what is wrong with it.
    const { workflow } = parseWorkflow(params.text, this.deps.log)
    if (!workflow) return { missing: [], unchecked: [] }
    return this.rolesMissing(withStepRoles(workflow, params.stepRoles), pins, {})
  }

  private async rolesMissing(
    workflow: Workflow,
    pins: Record<string, StepPick>,
    workflowPins: Record<string, StepPick>,
  ): Promise<RoleCheck> {
    const localRoles = this.deps.roles
    const naming = workflow.steps.flatMap((step) =>
      step.by === 'agent' && step.role !== undefined
        ? [{ step, role: step.role, spec: stepTargetSpecs({ pins }, step, workflowPins).host }]
        : [],
    )
    if (!localRoles || naming.length === 0) return { missing: [], unchecked: [] }
    const selfId = this.deps.remote?.selfHostId() ?? ''
    const selfName = this.deps.remote?.selfHostName() ?? ''
    const remote = naming.some(({ spec }) => !isSelfHostRef(spec, selfId, selfName))
    const refreshed = remote && (await this.refreshRemoteTargets(true))
    const hosts = new Map<string, Promise<RoleHost>>()
    const uses = await Promise.all(
      naming.map(async ({ step, role, spec }): Promise<RoleUse> => {
        const local = isSelfHostRef(spec, selfId, selfName)
        const target = local || !refreshed ? null : findRemoteTarget(this.remoteTargets, spec!)
        const key = local ? '' : (target?.hostId ?? spec!.toLowerCase())
        const host =
          hosts.get(key) ??
          (local
            ? localRoles().then((roles) => ({
                hostId: null,
                name: null,
                roles,
                agents: this.deps.agents().filter((agent) => !agent.disabled && !agent.missing),
              }))
            : this.remoteRoles(spec!, target))
        hosts.set(key, host)
        return { stepId: step.id, role, host: await host }
      }),
    )
    return checkRoleUses(uses)
  }

  private async remoteRoles(spec: string, target: HostBridgeTarget | null): Promise<RoleHost> {
    const hostId = target?.hostId ?? null
    const ready = (target?.agents ?? []).filter((agent) => agent.ready)
    const host = { hostId, name: target?.name ?? spec, agents: ready }
    if (!target) return { ...host, roles: 'failed' }
    if (!target.online || hostId === null) return { ...host, roles: 'offline' }
    const answer = await this.callRemote(
      { kind: 'list_roles', hostId },
      this.remoteTargetsTimeoutMs(),
    )
    if (!answer.ok) {
      const offline = answer.code === 'offline' && answer.remoteCode !== 'timeout'
      return { ...host, roles: offline ? 'offline' : 'failed' }
    }
    if (answer.data === null) return { ...host, roles: 'unsupported' }
    return { ...host, roles: Array.isArray(answer.data) ? (answer.data as KettuRole[]) : 'failed' }
  }

  /**
   * Starts a task through a library workflow, or through `resolved`, one the user approved on a
   * card, such as a session's agent wrote for this requirement alone. `from.outside` when someone
   * else's text set off the turn that asked for it, which every step then keeps.
   */
  async start(
    params: TaskStart,
    from?: { sessionId: string; outside?: boolean; channel?: boolean },
    given?: ResolvedWorkflow,
  ): Promise<TaskView> {
    const approved = given ?? (await this.deps.library.resolve(params.workflowId))
    const resolved: ResolvedWorkflow = {
      ...approved,
      workflow: withStepRoles(approved.workflow, params.stepRoles),
    }
    const projectPath = await this.deps.resolveProject(params.projectPath)
    const skip = [...new Set(params.skip ?? [])]
    const first = firstStep(resolved.workflow, skip)
    const initialPins: Record<string, StepPick> = {
      ...(params.pins ?? {}),
      ...(params.stepOverrides ?? {}),
    }
    const workflowPins = this.deps.library.pins(resolved.id)
    // A start from a session, a routine's or a Bot's among them, has nobody to choose another role.
    // One deleted after the client's own check fails its step, as one deleted mid-task does.
    if (params.rolesChecked !== true) {
      const steps = resolved.workflow.steps.filter((step) => !skip.includes(step.id))
      const { missing } = await this.rolesMissing(
        { ...resolved.workflow, steps },
        initialPins,
        workflowPins,
      )
      if (missing.length > 0) {
        throw new HostError(
          'restricted',
          missingRolesText(missing, (id) => stepName(resolved.workflow, id)),
        )
      }
    }
    const firstHostSpec =
      initialPins[first.id]?.host ?? workflowPins[first.id]?.host ?? first.host ?? null
    const firstIsRemote =
      first.by === 'agent' &&
      firstHostSpec !== null &&
      !isSelfHostRef(
        firstHostSpec,
        this.deps.remote?.selfHostId() ?? '',
        this.deps.remote?.selfHostName() ?? '',
      )
    const agents = this.deps.agents()
    const hostDefaultPool = this.deps.library.autoModelPool()
    const explicitTaskPool = params.stepModel?.mode === 'auto' ? params.stepModel.pool : undefined
    const hasExplicitTaskPool = explicitTaskPool !== undefined
    const effectivePool: AutoModelCandidate[] | null = hasExplicitTaskPool
      ? normalizeAutoModelPool(explicitTaskPool)
      : hostDefaultPool !== null
        ? hostDefaultPool.map((c) => ({ ...c }))
        : null
    const autoPoolSource: AutoPoolSource | null = hasExplicitTaskPool
      ? 'override'
      : hostDefaultPool !== null
        ? 'settings'
        : null
    const rawDefaultStepAgent = this.deps.defaultStepAgent?.() ?? DEFAULT_WORKFLOW_STEP_AGENT
    const defaultStepAgent: WorkflowDefaultStepAgent =
      params.stepModel?.mode === 'auto'
        ? { mode: 'auto' }
        : params.stepModel?.mode === 'follow'
          ? { mode: 'session' }
          : rawDefaultStepAgent
    let origin: StepPick | null = null
    if (params.stepModel?.mode === 'follow' && params.stepModel.pick) {
      origin = { ...params.stepModel.pick }
    } else if (from) {
      const sourceAgentId =
        this.deps.sourceAgent !== undefined
          ? await this.deps.sourceAgent(from.sessionId)
          : params.agentId
      if (sourceAgentId) {
        const sourceOpts = (await this.deps.sourceOptions?.(from.sessionId, sourceAgentId)) ?? {}
        origin = this.deps.pickOf(sourceAgentId, sourceOpts)
      }
    } else if (!params.autoAgent) {
      // 从新建会话页主动发起且未切 Auto 时，记录托盘所选 Agent/自定义模型/Effort 供 Follow session 沿用。
      origin = this.deps.pickOf(params.agentId, params.options)
    }
    // Snapshot Auto/Follow policy onto stepModel so subsequent Settings edits never mutate this task.
    const stepModel: TaskStepModelPolicy | null = params.stepModel
      ? params.stepModel.mode === 'auto'
        ? {
            mode: 'auto',
            pool: effectivePool ? effectivePool.map((c) => ({ ...c })) : null,
            ...(autoPoolSource ? { poolSource: autoPoolSource } : {}),
          }
        : params.stepModel.mode === 'follow'
          ? {
              mode: 'follow',
              ...(origin ? { pick: { ...origin } } : {}),
            }
          : structuredClone(params.stepModel)
      : defaultStepAgent.mode === 'auto' && effectivePool !== null
        ? {
            mode: 'auto',
            pool: effectivePool.map((c) => ({ ...c })),
            ...(autoPoolSource ? { poolSource: autoPoolSource } : {}),
          }
        : null
    const ignorePlanLimits = params.ignorePlanLimits === true

    // Capture explicit permission intent from the caller's original params before any agent switch.
    const rawModeKey = modeOptionIdFor(params.agentId)
    const rawUnrankedModeKey =
      rawModeKey === null && typeof params.options.mode === 'string' ? 'mode' : null
    const explicitModeValue =
      rawModeKey !== null && typeof params.options[rawModeKey] === 'string'
        ? (params.options[rawModeKey] as string)
        : rawUnrankedModeKey !== null
          ? (params.options[rawUnrankedModeKey] as string)
          : typeof params.options[SYNTHETIC_MODE_ID] === 'string'
            ? (params.options[SYNTHETIC_MODE_ID] as string)
            : undefined
    const codexPlanning =
      harnessOf(params.agentId) === 'codex' &&
      params.options[CODEX_COLLABORATION_OPTION_ID] === 'plan'
    const explicitOrSourcePermission: TaskPermissionPolicy | null =
      params.permissionMode !== undefined && params.permissionMode !== 'inherit'
        ? explicitTaskPermission({ permissionMode: params.permissionMode })
        : params.permissionMode !== 'inherit' && codexPlanning
          ? explicitTaskPermission({ permissionMode: 'ask' })
          : params.permissionMode !== 'inherit' && explicitModeValue !== undefined
            ? explicitTaskPermission({ agentId: params.agentId, mode: explicitModeValue })
            : from
              ? ((await this.deps.sourcePermission?.(from.sessionId)) ?? null)
              : null

    const firstPinned = Boolean(initialPins[first.id] || workflowPins[first.id])
    const firstExplicit = firstPinned || first.role !== undefined
    const firstDefault =
      first.by === 'agent' && !firstIsRemote && !firstPinned
        ? stepModel?.mode === 'locked'
          ? this.resolveLockedStepPick(stepModel.pick, agents)
          : !firstExplicit
            ? this.resolveDefaultStepPickFor(defaultStepAgent, origin, Boolean(from), agents)
            : null
        : null

    let effectiveAgentId = firstDefault ? firstDefault.by.agentId : params.agentId
    let firstPoolPick: StepPick | null = null
    let firstPoolBlocked = false
    const firstIsAutoMode =
      stepModel?.mode === 'auto' ||
      (stepModel === null && defaultStepAgent.mode === 'auto') ||
      (stepModel?.mode !== 'follow' && stepModel?.mode !== 'locked' && params.autoAgent === true)
    const firstUsesAuto =
      first.by === 'agent' &&
      !firstIsRemote &&
      !firstPinned &&
      stepModel?.mode !== 'locked' &&
      stepModel?.mode !== 'follow' &&
      (firstIsAutoMode || first.role !== undefined)
    const firstPinConflictsPool = (() => {
      if (!firstPinned || effectivePool === null || !firstIsAutoMode || firstIsRemote) return false
      const pin = initialPins[first.id] ?? workflowPins[first.id]
      if (!pin) return false
      const agent = agents.find((a) => a.id === pin.agentId)
      const callerPick = this.deps.pickOf(params.agentId, params.options)
      const concrete = resolveConcretePick(pin, callerPick, agent)
      return !isInAutoModelPool(effectivePool, concrete.agentId, concrete.model)
    })()

    if (firstUsesAuto && effectivePool !== null) {
      const now = this.now()
      const callerPick = params.autoAgent ? null : this.deps.pickOf(params.agentId, params.options)
      const selected = this.selectCandidateFromPool(
        effectivePool,
        first,
        agents,
        now,
        ignorePlanLimits,
        callerPick,
      )
      if (selected) {
        effectiveAgentId = selected.agentId
        firstPoolPick = selected
      } else {
        firstPoolBlocked = true
      }
    } else if (!firstDefault && first.by === 'agent' && !firstIsRemote && !firstPinned) {
      const now = this.now()
      const currentAgent = agents.find((a) => a.id === effectiveAgentId)
      const currentUnusable =
        blockedFor(
          currentAgent,
          { agentId: effectiveAgentId, model: null, effort: null },
          first,
          now,
        )?.kind === 'unusable'
      // Auto-pick from the allowed pool when requested, or when a host/task default strategy
      // falls back to Auto and the caller's agent cannot run workflow steps.
      if (
        params.autoAgent ||
        (!firstExplicit &&
          (defaultStepAgent.mode !== 'auto' || stepModel?.mode === 'auto') &&
          currentUnusable)
      ) {
        if (effectivePool !== null) {
          const selected = this.selectCandidateFromPool(
            effectivePool,
            first,
            agents,
            now,
            ignorePlanLimits,
            null,
          )
          if (selected) {
            effectiveAgentId = selected.agentId
            firstPoolPick = selected
          } else {
            firstPoolBlocked = true
          }
        } else {
          const preferred = pickFirstAutoAgent(
            first,
            agents,
            (a) => this.deps.library.autoPick(a.id, a.apiKey).allowed,
            now,
            ignorePlanLimits,
          )
          if (preferred) effectiveAgentId = preferred.id
        }
      }
    }

    // Fall back to Settings > Harness > New session mode when neither explicit params nor the
    // originating session supplied a permission policy.
    const permission: TaskPermissionPolicy | null =
      explicitOrSourcePermission ??
      (await this.deps.defaultPermission?.(effectiveAgentId)) ??
      (effectiveAgentId !== params.agentId
        ? ((await this.deps.defaultPermission?.(params.agentId)) ?? null)
        : null)

    let startOptions: Record<string, string | boolean>
    if (firstDefault) {
      startOptions = this.deps.optionsOf(firstDefault.by)
    } else if (firstPoolPick) {
      startOptions = this.deps.optionsOf(firstPoolPick)
    } else {
      const inheritedOptions = from
        ? ((await this.deps.sourceOptions?.(from.sessionId, effectiveAgentId)) ?? {})
        : {}
      const strippedOptions: Record<string, string | boolean> = {}
      if (effectiveAgentId === params.agentId) {
        for (const [id, value] of Object.entries(params.options)) {
          if (
            id === SYNTHETIC_MODE_ID ||
            (rawModeKey !== null && id === rawModeKey) ||
            (rawUnrankedModeKey !== null && id === rawUnrankedModeKey) ||
            (codexPlanning && id === CODEX_COLLABORATION_OPTION_ID)
          ) {
            continue
          }
          strippedOptions[id] = value
        }
      }
      startOptions = mergeWorkflowOptions(null, effectiveAgentId, inheritedOptions, strippedOptions)
    }
    if (first.by === 'agent' && !firstIsRemote && !firstPoolBlocked && !firstPinConflictsPool) {
      const pick = firstDefault
        ? firstDefault.by
        : firstPoolPick
          ? firstPoolPick
          : this.deps.pickOf(effectiveAgentId, startOptions)
      const agent = agents.find((a) => a.id === pick.agentId)
      const blocked = blockedFor(agent, pick, first, this.now())
      if (blocked && blocked.kind === 'unusable') {
        throw new HostError(
          'restricted',
          t('tasks.cannotStep', { agent: agent?.name ?? effectiveAgentId }),
        )
      }
    }
    const anyRemote = resolved.workflow.steps.some((step) => {
      if (step.by !== 'agent') return false
      const spec = initialPins[step.id]?.host ?? workflowPins[step.id]?.host ?? step.host ?? null
      return (
        spec !== null &&
        !isSelfHostRef(
          spec,
          this.deps.remote?.selfHostId() ?? '',
          this.deps.remote?.selfHostName() ?? '',
        )
      )
    })
    if (anyRemote) await this.refreshRemoteTargets(true)
    if (this.closed) throw new Error('Workflow engine is closed')
    const explicitTitle = params.title?.trim()
    const shouldGenerateDirectTitle = !explicitTitle && !from
    const worktrees = this.deps.worktrees
    const requestedWorktree = params.worktree
    const hasWorktree =
      worktrees !== null &&
      requestedWorktree !== false &&
      (Boolean(requestedWorktree?.repositories?.length) ||
        (await this.deps.git.isRepo(projectPath)))
    if (this.closed) throw new Error('Workflow engine is closed')
    const titlePromise: Promise<string> = explicitTitle
      ? Promise.resolve(explicitTitle)
      : from
        ? Promise.resolve()
            .then(() => this.deps.titleTask(from.sessionId, params.text, params.language))
            .then((title) => title ?? resolved.name)
        : Promise.resolve(firstLine(params.text) || resolved.name)
    const worktreePromise: Promise<WorktreeRecord | null> = hasWorktree
      ? Promise.resolve().then(() =>
          worktrees.create(
            projectPath,
            {
              base: (requestedWorktree && requestedWorktree.base) || 'HEAD',
              ...(requestedWorktree && requestedWorktree.branch
                ? { branch: requestedWorktree.branch }
                : {}),
              ...(requestedWorktree && requestedWorktree.repositories
                ? { repositories: requestedWorktree.repositories }
                : {}),
              text: params.text,
            },
            { agentId: effectiveAgentId, options: startOptions },
          ),
        )
      : Promise.resolve(null)
    const [titleResult, worktreeResult] = await Promise.allSettled([titlePromise, worktreePromise])
    const createdWorktree = worktreeResult.status === 'fulfilled' ? worktreeResult.value : null
    const cleanupCreatedWorktree = async (): Promise<void> => {
      if (!createdWorktree || !worktrees) return
      const target = { projectPath, record: createdWorktree, into: [] }
      const result = await worktrees.remove(target, 'delete')
      if (!result.removed) {
        this.deps.log('warn', `Kept an orphaned task worktree at ${createdWorktree.path}`)
      }
    }
    if (worktreeResult.status === 'rejected') {
      throw worktreeResult.reason
    }
    if (titleResult.status === 'rejected') {
      await cleanupCreatedWorktree()
      throw titleResult.reason
    }
    const title = titleResult.value
    const worktree = createdWorktree
    const now = this.now()
    const effectiveMaxRounds =
      params.maxRounds !== undefined ? params.maxRounds : (resolved.workflow.maxRounds ?? null)
    const effectiveMaxDurationMinutes =
      params.maxDurationMinutes !== undefined
        ? params.maxDurationMinutes
        : (resolved.workflow.maxDurationMinutes ?? null)
    const circuitBreaker: TaskCircuitBreaker | null =
      effectiveMaxRounds !== null || effectiveMaxDurationMinutes !== null
        ? {
            maxRounds: effectiveMaxRounds,
            maxDurationMinutes: effectiveMaxDurationMinutes,
            tripped: null,
            pausedMs: 0,
          }
        : null
    const task: TaskRecord = {
      id: `t-${this.random().padEnd(12, '0').slice(0, 12)}`,
      projectPath,
      title: cutText(title, 120),
      ...(explicitTitle ? { titleManuallySet: true } : {}),
      ...(params.language ? { language: params.language } : {}),
      text: params.text,
      workflowId: resolved.id,
      workflowName: resolved.name,
      workflowSource: resolved.source,
      workflowHash: resolved.hash,
      workflow: resolved.workflow,
      first: { agentId: effectiveAgentId, options: { ...startOptions } },
      origin,
      ...(permission ? { permission } : {}),
      ...(stepModel ? { stepModel } : {}),
      ...(effectivePool !== null ? { autoPool: effectivePool.map((c) => ({ ...c })) } : {}),
      ...(autoPoolSource !== null ? { autoPoolSource } : {}),
      ...(ignorePlanLimits ? { ignorePlanLimits: true } : {}),
      ...(circuitBreaker ? { circuitBreaker } : {}),
      ...(skip.length > 0 ? { skipped: skip } : {}),
      pins: structuredClone(initialPins),
      status: 'running',
      end: null,
      rounds: [],
      waiting: [],
      lanes: [{ id: MAIN, parent: null, worktree, base: null, state: 'open', createdAt: now }],
      arrows: {},
      extra: {},
      ahead: {},
      notes: [],
      ending: null,
      needing: false,
      from: from ? { sessionId: from.sessionId } : null,
      outside: from?.outside === true,
      ...(from?.channel ? { channel: true as const } : {}),
      pinnedAt: null,
      archivedAt: null,
      unread: false,
      createdAt: now,
      updatedAt: now,
      endedAt: null,
    }
    let inserted = false
    let view: TaskView
    try {
      if (!TASK_ID.test(task.id)) throw new Error('Bad task id')
      view = await this.locked(async () => {
        if (this.closed) throw new Error('Workflow engine is closed')
        this.tasks.set(task.id, task)
        inserted = true
        this.activate(task, task.workflow.steps[0]!.id, MAIN, {})
        await this.changes.pass(task)
        this.advance(task)
        this.save(task)
        this.armBreakerTimer()
        this.pump()
        return this.view(task)
      })
    } catch (error) {
      if (!inserted) await cleanupCreatedWorktree()
      throw error
    }
    if (shouldGenerateDirectTitle) {
      const startPick = this.deps.pickOf(effectiveAgentId, startOptions)
      void this.generateTaskTitle(task.id, params.text, params.language, {
        agentId: effectiveAgentId,
        model: startPick.model,
      })
    }
    return view
  }

  // The flow.

  /** A step an arrow reached: waiting until its join, its person and a free session allow. */
  private activate(
    task: TaskRecord,
    stepId: string,
    lane: string,
    extra: { sentBack?: SentBack; retryNote?: string | null; userInput?: StepUserInput | null },
  ): void {
    const existing = task.waiting.find((w) => w.stepId === stepId)
    if (existing) {
      if (!existing.arrivals.includes(lane)) existing.arrivals.push(lane)
      if (extra.retryNote !== undefined) existing.retryNote = extra.retryNote
      if (extra.userInput !== undefined) {
        if (extra.userInput) existing.userInput = structuredClone(extra.userInput)
        else delete existing.userInput
      }
      return
    }
    task.waiting.push({
      stepId,
      since: this.now(),
      arrivals: [lane],
      sentBack: extra.sentBack ?? null,
      retryNote: extra.retryNote ?? null,
      ...(extra.userInput ? { userInput: structuredClone(extra.userInput) } : {}),
      blocked: null,
      picker: null,
    })
  }

  /**
   * Whether a step can start: no other live round or waiting step can still reach it, so every
   * branch that leads to it has arrived. `except` are rounds that already reported toward it.
   */
  private joinReady(task: TaskRecord, stepId: string, except: ReadonlySet<string> = new Set()) {
    for (const round of task.rounds) {
      if (!LIVE.has(round.state) || except.has(round.id) || round.stepId === stepId) continue
      if (forwardReach(task.workflow, round.stepId).has(stepId)) return false
    }
    for (const waiting of task.waiting) {
      if (waiting.stepId === stepId) continue
      if (forwardReach(task.workflow, waiting.stepId).has(stepId)) return false
    }
    return true
  }

  /** The task's starting/main session pick that steps inherit when no model override is set. */
  private inheritedPick(task: TaskRecord): StepPick {
    return this.deps.pickOf(task.first.agentId, task.first.options)
  }

  /** Whether a step has an explicit pin or role configuration that overrides host defaults. */
  private isExplicitStep(
    task: TaskRecord,
    step: WorkflowStep,
    workflowPins: Record<string, StepPick>,
  ): boolean {
    return Boolean(
      task.pins[step.id] ||
      this.effectiveWorkflowPin(task, workflowPins, step.id) ||
      step.role !== undefined,
    )
  }

  /**
   * 按宿主默认策略解析未单独 Pin、无 role 约束的本机步骤模型：
   * - `auto`：返回 null，交由上一步 Agent 动态挑；
   * - `session`（默认）：跟随发起会话或新建会话托盘选中的 Agent + 模型（含自定义模型 ID 原样透传）+ Effort；
   * - `pinned`：使用全局固定 Agent + 模型（含自定义模型 ID）+ 可选 Effort。
   */
  private resolveDefaultStepPickFor(
    setting: WorkflowDefaultStepAgent,
    origin: StepPick | null,
    _hasFrom: boolean,
    agents: readonly WorkflowAgent[],
  ): HeldPick | null {
    if (setting.mode === 'auto') return null
    if (setting.mode === 'session') {
      if (!origin) return null
      const agent = agents.find((a) => a.id === origin.agentId)
      if (!agent || agent.missing || agent.disabled || !STEP_HARNESSES.has(agent.harness)) {
        return null
      }
      if (origin.model !== null && origin.model.trim() === '') return null
      const listed =
        origin.model !== null &&
        agent.models !== null &&
        agent.models.some((m) => m.value === origin.model && !m.custom)
      let effort = origin.effort
      if (effort !== null && listed) {
        const offered = effortsOf(agent, origin.model)
        if (offered !== null) {
          effort = offered.length > 0 ? carriedEffort(offered, effort) : null
        }
      }
      return {
        by: { agentId: origin.agentId, model: origin.model, effort },
        pickedBy: { kind: 'default_session' },
        reason: null,
      }
    }
    const agent = agents.find((a) => a.id === setting.agentId)
    if (!agent || agent.missing || agent.disabled || !STEP_HARNESSES.has(agent.harness)) {
      return null
    }
    if (setting.model.trim() === '') return null
    const listed =
      agent.models !== null && agent.models.some((m) => m.value === setting.model && !m.custom)
    let effort = setting.effort ?? null
    if (effort !== null && listed) {
      const offered = effortsOf(agent, setting.model)
      if (offered !== null) {
        effort = offered.length > 0 ? carriedEffort(offered, effort) : null
      }
    }
    return {
      by: { agentId: setting.agentId, model: setting.model, effort },
      pickedBy: { kind: 'default_pinned' },
      reason: null,
    }
  }

  /**
   * Switches a review step to another model strictly within Auto's allowed scope when the default
   * pick matches a reviewed step; falls back to the same model with a localized reason if none fits.
   */
  private applyCrossReviewAvoidance(
    task: TaskRecord,
    step: WorkflowStep,
    base: HeldPick,
    agents: readonly WorkflowAgent[],
  ): HeldPick {
    const result = pickCrossReviewAlternative({
      task,
      step,
      basePick: base.by,
      inherited: this.inheritedPick(task),
      agents,
      allowed: (agent) => this.deps.library.autoPick(agent.id, agent.apiKey).allowed,
      now: this.now(),
      pool: effectiveAutoPool(task),
    })
    if (result.kind === 'keep') return base
    if (result.kind === 'same_model') {
      const key =
        result.scope === 'pool'
          ? 'tasks.crossReviewNoOtherInPool'
          : 'tasks.crossReviewNoOtherInAuto'
      return { ...base, reason: t(key) }
    }
    const reason =
      result.kind === 'switched_agent'
        ? t('tasks.crossReviewSwitched', { agent: result.agentName })
        : t('tasks.crossReviewSwitchedModel', { agent: result.agentName, model: result.model })
    return { by: result.pick, pickedBy: base.pickedBy, reason }
  }

  /**
   * 按任务级显式锁定策略解析步骤执行规格：
   * - 原样保留锁定的 Agent 与模型（含自定义/中转模型 ID）；
   * - 对已知目录模型按目标支持的思考层级做兼容映射；自定义模型或未加载目录时原样透传 effort。
   */
  private resolveLockedStepPick(pick: StepPick, agents: readonly WorkflowAgent[]): HeldPick {
    const agent = agents.find((a) => a.id === pick.agentId)
    const model = pick.model
    const listed =
      agent !== undefined &&
      model !== null &&
      agent.models !== null &&
      agent.models.some((m) => m.value === model && !m.custom)
    let effort = pick.effort
    if (effort !== null && agent && (listed || model === null)) {
      const offered = effortsOf(agent, model)
      if (offered !== null) {
        effort = offered.length > 0 ? carriedEffort(offered, effort) : null
      }
    }
    return {
      by: {
        agentId: pick.agentId,
        model,
        effort,
        ...(pick.host !== undefined ? { host: pick.host } : {}),
        ...(pick.project !== undefined ? { project: pick.project } : {}),
      },
      pickedBy: { kind: 'default_pinned' },
      reason: null,
    }
  }

  private resolveDefaultStepPick(
    task: TaskRecord,
    step: WorkflowStep,
    workflowPins: Record<string, StepPick>,
    agents: readonly WorkflowAgent[],
  ): HeldPick | null {
    if (step.by !== 'agent' || this.isRemoteStep(task, step)) return null
    if (task.stepModel?.mode === 'locked') {
      // 任务级全流程锁定优先于宿主默认策略、步骤角色与交叉审查自动换模，仅单步显式 Pin 可覆盖。
      if (task.pins[step.id] || workflowPins[step.id]) return null
      return this.resolveLockedStepPick(task.stepModel.pick, agents)
    }
    if (task.stepModel?.mode === 'auto') return null
    if (this.isExplicitStep(task, step, workflowPins)) return null
    if (task.stepModel?.mode === 'follow') {
      const origin =
        task.stepModel.pick ?? (task.origin !== undefined ? task.origin : this.inheritedPick(task))
      const base = this.resolveDefaultStepPickFor(
        { mode: 'session' },
        origin,
        task.from !== null,
        agents,
      )
      if (!base) return null
      return this.applyCrossReviewAvoidance(task, step, base, agents)
    }
    const setting = this.deps.defaultStepAgent?.() ?? DEFAULT_WORKFLOW_STEP_AGENT
    const origin = task.origin !== undefined ? task.origin : this.inheritedPick(task)
    const base = this.resolveDefaultStepPickFor(setting, origin, task.from !== null, agents)
    if (!base) return null
    return this.applyCrossReviewAvoidance(task, step, base, agents)
  }

  /** Whether `task` executes unpinned steps in Auto mode (as opposed to follow/session/locked). */
  private isAutoModeTask(task: Pick<TaskRecord, 'stepModel'>): boolean {
    if (task.stepModel?.mode === 'locked' || task.stepModel?.mode === 'follow') return false
    if (task.stepModel?.mode === 'auto') return true
    return (this.deps.defaultStepAgent?.() ?? DEFAULT_WORKFLOW_STEP_AGENT).mode === 'auto'
  }

  /** Effective workflow-level pin for `stepId`, honoring any task-level "Back to Auto" override. */
  private effectiveWorkflowPin(
    task: TaskRecord,
    workflowPins: Record<string, StepPick>,
    stepId: string,
  ): StepPick | null {
    if (task.ignoredWorkflowPins?.includes(stepId)) return null
    return workflowPins[stepId] ?? null
  }

  /** Picks the best usable `(Agent, Model)` from a restricted pool for `step`. */
  private selectCandidateFromPool(
    pool: readonly AutoModelCandidate[],
    step: WorkflowStep,
    agents: readonly WorkflowAgent[],
    now: number,
    ignorePlanLimits: boolean,
    preferred: StepPick | null = null,
    exclude: readonly { agentId: AgentId; model: string | null }[] = [],
  ): StepPick | null {
    return selectPoolCandidate({
      pool,
      step,
      agents,
      allowed: (agent) => this.deps.library.autoPick(agent.id, agent.apiKey).allowed,
      now,
      ignorePlanLimits,
      preferred,
      exclude,
    })
  }

  /**
   * Resolves a step strictly within `pool`, enforcing host Auto permissions, step capability,
   * plan limits, and cross-review separation. Never falls back outside `pool`.
   */
  private pickFromAutoPool(
    task: TaskRecord,
    step: WorkflowStep,
    agents: readonly WorkflowAgent[],
    pool: readonly AutoModelCandidate[],
    pickedBy: PickedBy,
    preferred: StepPick | null = null,
    reason: string | null = null,
  ): HeldPick | { blocked: NonNullable<WaitingRecord['blocked']> } {
    const now = this.now()
    const ignorePlanLimits = task.ignorePlanLimits === true
    const evaluation = evaluateAutoModelPool(
      pool,
      step,
      agents,
      (agent) => this.deps.library.autoPick(agent.id, agent.apiKey).allowed,
      now,
      { ignorePlanLimits },
    )
    if (evaluation.usable.length === 0) {
      return { blocked: poolUnavailableReason(pool, evaluation.issues) }
    }
    const reviewedDone = step.reviewOf.length > 0 ? reviewed(task, step) : []
    const allowShared = task.allowSharedReviewSteps?.includes(step.id) === true
    const exclude = allowShared ? [] : reviewedDone
    const selected = this.selectCandidateFromPool(
      pool,
      step,
      agents,
      now,
      ignorePlanLimits,
      preferred,
      exclude,
    )
    if (!selected) {
      return {
        blocked: {
          kind: 'pool_conflict',
          conflict: 'review',
          ...(reviewedDone[0]
            ? { agentId: reviewedDone[0].agentId, model: reviewedDone[0].model }
            : {}),
          reviewedSteps: reviewedDone.map((done) => done.stepId),
        },
      }
    }
    return { by: selected, pickedBy, reason }
  }

  /** Checks whether a pinned pick stays inside the task's locked Auto pool when Auto pool mode is active. */
  private checkPinAgainstPool(
    task: TaskRecord,
    pick: StepPick,
    agent: WorkflowAgent | undefined,
    pool: readonly AutoModelCandidate[],
  ): { pick: StepPick } | { blocked: NonNullable<WaitingRecord['blocked']> } {
    const concrete = resolveConcretePick(pick, this.inheritedPick(task), agent)
    if (!isInAutoModelPool(pool, concrete.agentId, concrete.model)) {
      return {
        blocked: {
          kind: 'pool_conflict',
          conflict: 'pin',
          agentId: concrete.agentId,
          model: concrete.model,
        },
      }
    }
    // As the start of the step checks it: a model the agent no longer offers makes the step wait.
    if (agent?.models && !agent.models.some((m) => m.value === concrete.model)) {
      return { blocked: { kind: 'unusable', agentId: concrete.agentId, why: 'model' } }
    }
    return { pick: concrete }
  }

  /** The Auto pool that holds for who does `step`, by one rule for the choice and the start. */
  private poolFor(task: TaskRecord, step: WorkflowStep): readonly AutoModelCandidate[] | null {
    const workflowPins = this.deps.library.pins(task.workflowId)
    const pinned = task.pins[step.id] ?? this.effectiveWorkflowPin(task, workflowPins, step.id)
    return poolForStep(task, step, this.isAutoModeTask(task), Boolean(pinned))
  }

  /** Who does a step, by the order the design gives; null with why when nobody can yet. */
  private whoFor(
    task: TaskRecord,
    step: WorkflowStep,
    waiting: WaitingRecord,
    agents: readonly WorkflowAgent[],
  ): HeldPick | { blocked: NonNullable<WaitingRecord['blocked']> } {
    const inherited = this.inheritedPick(task)
    const workflowPins = this.deps.library.pins(task.workflowId)
    const pool = this.poolFor(task, step)
    const autoModeTask = this.isAutoModeTask(task)
    const now = this.now()
    const ignorePlanLimits = task.ignorePlanLimits === true
    const resolve = (pick: StepPick): StepPick =>
      resolveStepPick(
        pick,
        inherited,
        agents.find((a) => a.id === pick.agentId),
      )
    const previous = task.rounds.findLast((r) => r.stepId === step.id && r.by !== null)
    const resolvePin = (pick: StepPick, kind: 'task_pin' | 'workflow_pin'): StepPick => {
      // Keep the previous round's pick when the same unset pin already ran before agent options
      // were cached, so populating default options later does not break session reuse on send-back.
      if (
        pick.model === null &&
        pick.effort === null &&
        (pick.fast ?? null) === null &&
        !pick.serviceTier &&
        pick.agentId === task.first.agentId &&
        previous?.by &&
        previous.pickedBy.kind === kind &&
        previous.by.agentId === pick.agentId &&
        previous.by.model === null
      ) {
        return { ...previous.by }
      }
      return resolve(pick)
    }
    const pinned = task.pins[step.id]
    if (pinned) {
      const resolvedPin = resolvePin(pinned, 'task_pin')
      if (pool !== null) {
        const checked = this.checkPinAgainstPool(
          task,
          resolvedPin,
          agents.find((a) => a.id === resolvedPin.agentId),
          pool,
        )
        if ('blocked' in checked) return checked
        return { by: checked.pick, pickedBy: { kind: 'task_pin' }, reason: null }
      }
      return { by: resolvedPin, pickedBy: { kind: 'task_pin' }, reason: null }
    }
    const workflowPin = this.effectiveWorkflowPin(task, workflowPins, step.id)
    if (workflowPin) {
      const resolvedPin = resolvePin(workflowPin, 'workflow_pin')
      if (pool !== null) {
        const checked = this.checkPinAgainstPool(
          task,
          resolvedPin,
          agents.find((a) => a.id === resolvedPin.agentId),
          pool,
        )
        if ('blocked' in checked) return checked
        return { by: checked.pick, pickedBy: { kind: 'workflow_pin' }, reason: null }
      }
      return {
        by: resolvedPin,
        pickedBy: { kind: 'workflow_pin' },
        reason: null,
      }
    }
    if (previous?.by) {
      if (pool !== null) {
        const prevAgent = agents.find((a) => a.id === previous.by!.agentId)
        const concrete = resolveConcretePick(previous.by, inherited, prevAgent)
        const prevAllowed = isPoolPickUsable({
          agent: prevAgent,
          concrete,
          step,
          pool,
          allowed:
            prevAgent !== undefined &&
            this.deps.library.autoPick(prevAgent.id, prevAgent.apiKey).allowed,
          now,
          ignorePlanLimits,
        })
        const collides = collidesWithReviewed(task, step, concrete, agents)
        if (prevAllowed && !collides) {
          return {
            by: concrete,
            pickedBy: { kind: 'previous', roundId: previous.id },
            reason: null,
          }
        }
        const picked = this.pickFromAutoPool(
          task,
          step,
          agents,
          pool,
          { kind: 'previous', roundId: previous.id },
          concrete,
          prevAllowed && collides
            ? null
            : 'Switched within the Auto candidate pool because the previous model is unavailable',
        )
        if (!('blocked' in picked) && prevAllowed && collides) {
          return { ...picked, reason: crossReviewSwitchReason(concrete.agentId, picked.by, agents) }
        }
        return picked
      }
      const base: HeldPick = {
        by: { ...previous.by },
        pickedBy: { kind: 'previous', roundId: previous.id },
        reason: null,
      }
      return enforcesCrossReview(task, step)
        ? this.applyCrossReviewAvoidance(task, step, base, agents)
        : base
    }
    if (task.rounds.length === 0) {
      const defaultPick = this.resolveDefaultStepPick(task, step, workflowPins, agents)
      if (defaultPick) return defaultPick
      if (pool !== null) {
        return this.pickFromAutoPool(task, step, agents, pool, { kind: 'first' }, inherited)
      }
      return {
        by: inherited,
        pickedBy: { kind: 'first' },
        reason: null,
      }
    }
    const held = task.ahead[step.id]
    if (held) {
      if (pool !== null) {
        const heldAgent = agents.find((a) => a.id === held.by.agentId)
        const concrete = resolveConcretePick(held.by, inherited, heldAgent)
        const heldValid = isPoolPickUsable({
          agent: heldAgent,
          concrete,
          step,
          pool,
          allowed:
            heldAgent !== undefined &&
            this.deps.library.autoPick(heldAgent.id, heldAgent.apiKey).allowed,
        })
        if (!heldValid) {
          delete task.ahead[step.id]
          return this.pickFromAutoPool(task, step, agents, pool, { ...held.pickedBy }, concrete)
        }
        return { by: concrete, pickedBy: { ...held.pickedBy }, reason: held.reason }
      }
      return { by: { ...held.by }, pickedBy: { ...held.pickedBy }, reason: held.reason }
    }
    const defaultPick = this.resolveDefaultStepPick(task, step, workflowPins, agents)
    if (defaultPick) return defaultPick
    if (waiting.picker) return { blocked: { kind: 'picking', roundId: waiting.picker } }
    // When a local Auto step follows a remote, structured-report, triggered input, or user-completed
    // collab predecessor (which cannot call pick_step_agents), auto-pick from ready local agents.
    const autoPickPrev = this.latestAutoPickPredecessor(task, step)
    if (autoPickPrev) {
      return this.autoPickLocal(task, step, agents, autoPickPrev)
    }
    if ((waiting.userInput && autoModeTask) || flowChanged(task)) {
      const prevDone = task.rounds.findLast((r) => r.state === 'done' && r.by !== null) ?? null
      return this.autoPickLocal(task, step, agents, prevDone)
    }
    if (pool !== null) {
      const prevDone = task.rounds.findLast((r) => r.state === 'done' && r.by !== null)
      const pickedBy: PickedBy = prevDone?.by
        ? {
            kind: 'agent',
            stepId: prevDone.stepId,
            roundId: prevDone.id,
            agentId: prevDone.by.agentId,
          }
        : { kind: 'first' }
      return this.pickFromAutoPool(task, step, agents, pool, pickedBy, inherited)
    }
    return { blocked: { kind: 'no_picker' } }
  }

  /** Finds the latest completed predecessor that could not call pick_step_agents when handing off to `step`. */
  private latestAutoPickPredecessor(task: TaskRecord, step: WorkflowStep): RoundRecord | null {
    const visited = new Set<string>()
    const incoming = (stepId: string): WorkflowStep[] =>
      task.workflow.steps.filter(
        (s) =>
          s.id !== stepId &&
          !visited.has(s.id) &&
          s.outcomes.some((o) => !isBackArrow(task.workflow, s.id, o) && o.to.includes(stepId)),
      )
    const queue = incoming(step.id)
    const predecessorIds = new Set<string>()
    while (queue.length > 0) {
      const candidate = queue.shift()!
      if (visited.has(candidate.id)) continue
      visited.add(candidate.id)
      predecessorIds.add(candidate.id)
      if (candidate.by === 'you') {
        queue.push(...incoming(candidate.id))
      }
    }
    return (
      task.rounds.findLast(
        (r) =>
          r.state === 'done' &&
          predecessorIds.has(r.stepId) &&
          (Boolean(r.hostId || r.structuredReport || r.userInput) ||
            isInteractiveStep(task, r.stepId)),
      ) ?? null
    )
  }

  /** Engine-side local auto-pick after a predecessor that cannot call pick_step_agents. */
  private autoPickLocal(
    task: TaskRecord,
    step: WorkflowStep,
    agents: readonly WorkflowAgent[],
    prev: RoundRecord | null,
  ): HeldPick | { blocked: NonNullable<WaitingRecord['blocked']> } {
    const pickedBy: PickedBy = prev?.by
      ? {
          kind: 'agent',
          stepId: prev.stepId,
          roundId: prev.id,
          agentId: prev.by.agentId,
        }
      : { kind: 'first' }
    const pool = effectiveAutoPool(task)
    if (pool !== null) {
      return this.pickFromAutoPool(task, step, agents, pool, pickedBy, this.inheritedPick(task))
    }
    const now = this.now()
    const inherited = this.inheritedPick(task)
    const candidates = agents.filter(
      (agent) =>
        !agent.disabled &&
        !agent.missing &&
        STEP_HARNESSES.has(agent.harness) &&
        this.deps.library.autoPick(agent.id, agent.apiKey).allowed,
    )
    if (candidates.length === 0) return { blocked: { kind: 'no_agent' } }

    const reviewedDone = reviewed(task, step)
    const preferOrder = [
      ...candidates.filter((a) => a.id === inherited.agentId),
      ...candidates.filter((a) => a.id !== inherited.agentId),
    ]
    const buildPick = (agent: WorkflowAgent): StepPick =>
      resolveStepPick({ agentId: agent.id, model: null, effort: null }, inherited, agent)
    const ignorePlanLimits = task.ignorePlanLimits === true
    const usable = preferOrder
      .map((agent) => ({ agent, pick: buildPick(agent) }))
      .filter(
        ({ agent, pick }) => blockedFor(agent, pick, step, now, { ignorePlanLimits }) === null,
      )
    const distinct = usable.find(
      ({ pick }) =>
        !reviewedDone.some((done) => done.agentId === pick.agentId && done.model === pick.model),
    )
    const chosen = distinct ?? usable[0]
    if (!chosen) {
      const firstBlocked = blockedFor(preferOrder[0], buildPick(preferOrder[0]!), step, now, {
        ignorePlanLimits,
      })
      return { blocked: firstBlocked ?? { kind: 'no_agent' } }
    }
    const base: HeldPick = { by: chosen.pick, pickedBy, reason: null }
    return !distinct && step.reviewOf.length > 0
      ? this.applyCrossReviewAvoidance(task, step, base, agents)
      : base
  }

  /** 判断某步骤当前是否指向远端主机（而非本机）。 */
  private isRemoteStep(task: TaskRecord, step: WorkflowStep): boolean {
    if (step.by !== 'agent') return false
    const specs = stepTargetSpecs(task, step, this.deps.library.pins(task.workflowId))
    if (specs.host === null) return false
    return !isSelfHostRef(
      specs.host,
      this.deps.remote?.selfHostId() ?? '',
      this.deps.remote?.selfHostName() ?? '',
    )
  }

  /** 判断整条 Task 是否包含任何远端步骤或活跃远端轮次。 */
  private taskUsesRemote(task: TaskRecord): boolean {
    if (task.rounds.some((r) => Boolean(r.hostId) && LIVE.has(r.state))) return true
    return task.workflow.steps.some((step) => this.isRemoteStep(task, step))
  }

  private resolveStepHost(task: TaskRecord, step: WorkflowStep) {
    return resolveStepHostTarget({
      task,
      step,
      workflowPins: this.deps.library.pins(task.workflowId),
      hasRemote: Boolean(this.deps.remote),
      selfHostId: this.deps.remote?.selfHostId() ?? '',
      selfHostName: this.deps.remote?.selfHostName() ?? '',
      targets: this.remoteTargets,
      fetchedAt: this.remoteTargetsFetchedAt,
      now: this.now(),
      ttlMs: REMOTE_TARGETS_TTL_MS,
    })
  }

  /** Moves every waiting step that can go into a round, and holds the rest with why. */
  private advance(task: TaskRecord): void {
    if (task.status !== 'running') return
    if (task.circuitBreaker?.tripped) return
    const now = this.now()
    if (this.checkDurationBreaker(task, now)) return
    const agents = this.deps.agents()
    const workflowPins = this.deps.library.pins(task.workflowId)
    let needsRefresh = false
    for (const waiting of [...task.waiting]) {
      if (waiting.heldAtStart) continue
      if (!this.joinReady(task, waiting.stepId)) {
        waiting.blocked = null
        continue
      }
      if (isLeftOut(task, waiting.stepId)) {
        waiting.blocked = null
        this.changes.passSoon(task)
        continue
      }
      const step = stepOf(task.workflow, waiting.stepId)
      if (!step) {
        task.waiting = task.waiting.filter((w) => w !== waiting)
        continue
      }
      if (this.checkRoundBreaker(task, now)) {
        break
      }
      const lane = this.laneOfJoin(task, waiting.arrivals)
      const merging = waiting.arrivals.filter((id) => id !== lane)
      const base = {
        id: this.roundId(task),
        stepId: step.id,
        n: task.rounds.filter((r) => r.stepId === step.id).length + 1,
        reason: null,
        sessionId: null,
        lane,
        queuedAt: now,
        startedAt: null,
        endedAt: null,
        outcome: null,
        note: null,
        document: null,
        sentBack: waiting.sentBack,
        retryNote: waiting.retryNote,
        ...(waiting.userInput ? { userInput: structuredClone(waiting.userInput) } : {}),
        stuck: null,
        asking: false,
        merge: merging.length > 0 ? { lanes: merging, conflicts: [], error: null } : null,
        reminded: false,
        turned: false,
        picks: null,
        reviewShared: false,
      }
      if (step.by === 'you') {
        task.rounds.push({ ...base, state: 'person', by: null, pickedBy: { kind: 'person' } })
        task.waiting = task.waiting.filter((w) => w !== waiting)
        continue
      }

      const targetInfo = this.resolveStepHost(task, step)
      if (targetInfo.kind === 'blocked') {
        waiting.blocked = targetInfo.reason
        if (targetInfo.refresh) needsRefresh = true
        continue
      }

      if (targetInfo.kind === 'remote') {
        const previous = task.rounds.findLast(
          (r) => r.stepId === step.id && r.hostId === targetInfo.hostId && r.by !== null,
        )
        const taskPin = task.pins[step.id] ?? null
        const workflowPin = workflowPins[step.id] ?? null
        const held = task.ahead[step.id] ?? null
        let explicitPick: StepPick | null = null
        let pickedBy: PickedBy
        let reason: string | null = null

        if (taskPin) {
          explicitPick = taskPin
          pickedBy = { kind: 'task_pin' }
        } else if (workflowPin) {
          explicitPick = workflowPin
          pickedBy = { kind: 'workflow_pin' }
        } else if (previous?.by) {
          explicitPick = previous.by
          pickedBy = { kind: 'previous', roundId: previous.id }
        } else if (held) {
          explicitPick = held.by
          pickedBy = { ...held.pickedBy }
          reason = held.reason
        } else if (task.stepModel?.mode === 'locked') {
          explicitPick = task.stepModel.pick
          pickedBy = { kind: 'default_pinned' }
        } else {
          const prevDone = task.rounds.findLast((r) => r.state === 'done' && r.by !== null)
          pickedBy =
            stepIndex(task.workflow, step.id) === 0 || !prevDone?.by
              ? { kind: 'first' }
              : {
                  kind: 'agent',
                  stepId: prevDone.stepId,
                  roundId: prevDone.id,
                  agentId: prevDone.by.agentId,
                }
        }

        const selected = pickRemoteAgent(targetInfo.target, task.first.agentId, explicitPick)
        if ('blocked' in selected) {
          waiting.blocked = selected.blocked
          continue
        }
        const chosen = selected.pick
        // 仅在上一轮正常完成（如被退回重做）且目标主机、项目和执行配置均未变化时复用远端会话。
        const resumeRemote =
          previous?.sessionId &&
          previous.state === 'done' &&
          previous.hostId === targetInfo.hostId &&
          (previous.projectPath ?? null) === targetInfo.projectPath &&
          previous.by?.agentId === chosen.agentId &&
          previous.by.model === chosen.model &&
          previous.by.effort === chosen.effort
            ? previous.sessionId
            : null
        // A start that may have arrived is repeated, unless something else is to run now.
        const launch =
          waiting.launch?.hostId === targetInfo.hostId &&
          previous?.by &&
          samePick(previous.by, chosen) &&
          (previous.projectPath ?? null) === targetInfo.projectPath
            ? waiting.launch
            : null
        task.rounds.push({
          ...base,
          state: 'queued',
          by: chosen,
          pickedBy,
          reason,
          sessionId: launch ? launch.sessionId : resumeRemote,
          ...(launch ? { launch } : {}),
          ...(launch && previous?.pathsRecorded ? { pathsRecorded: true } : {}),
          hostId: targetInfo.hostId,
          hostName: targetInfo.hostName,
          projectPath: targetInfo.projectPath,
          // 远端步骤不共享本机 Git 仓库，无需本机分支合并。
          merge: null,
        })
        delete task.ahead[step.id]
        task.waiting = task.waiting.filter((w) => w !== waiting)
        continue
      }

      const who = this.whoFor(task, step, waiting, agents)
      if ('blocked' in who) {
        waiting.blocked = who.blocked
        continue
      }
      const blocked = blockedFor(
        agents.find((a) => a.id === who.by.agentId),
        who.by,
        step,
        now,
        { ignorePlanLimits: task.ignorePlanLimits === true },
      )
      if (blocked) {
        waiting.blocked = blocked
        continue
      }
      // 仅在上一轮正常完成（如被退回重做）且执行者/模型/思考深度未变化时复用旧会话，
      // 避免对已停止或切换模型的接管轮次误复用旧会话。
      const previous = task.rounds.findLast(
        (r) => r.stepId === step.id && !r.hostId && r.sessionId !== null,
      )
      const resume =
        previous?.sessionId &&
        previous.state === 'done' &&
        previous.lane === lane &&
        previous.by?.agentId === who.by.agentId &&
        previous.by.model === who.by.model &&
        previous.by.effort === who.by.effort &&
        this.deps.sessions.has(previous.sessionId)
          ? previous.sessionId
          : null
      task.rounds.push({
        ...base,
        state: 'queued',
        by: who.by,
        pickedBy: who.pickedBy,
        reason: who.reason,
        sessionId: resume,
      })
      delete task.ahead[step.id]
      task.waiting = task.waiting.filter((w) => w !== waiting)
    }
    this.armLimitTimer()
    this.armBreakerTimer()
    this.syncRemoteEvents()
    if (needsRefresh) {
      void this.refreshRemoteTargets(true).then((refreshed) => {
        if (refreshed && !this.closed) this.recheck()
      })
    }
  }

  /** The lane a join works in: the nearest one every arriving branch comes from. */
  private laneOfJoin(task: TaskRecord, arrivals: string[]): string {
    if (arrivals.length <= 1) return arrivals[0] ?? MAIN
    const chain = (id: string): string[] => {
      const out: string[] = []
      let at: LaneRecord | undefined = task.lanes.find((l) => l.id === id)
      while (at) {
        out.push(at.id)
        at = at.parent ? task.lanes.find((l) => l.id === at!.parent) : undefined
      }
      return out
    }
    const [head, ...rest] = arrivals.map(chain)
    return head!.find((id) => rest.every((c) => c.includes(id))) ?? MAIN
  }

  private roundId(task: TaskRecord): string {
    return `r${task.rounds.length + 1}-${this.random().slice(0, 6)}`
  }

  /**
   * Starts queued rounds, oldest first, while fewer step sessions work than the host's limit and
   * than a task's own, so one task with parallel branches leaves room for the others.
   */
  private pump(): void {
    if (this.closed) return
    const limit = this.deps.workingLimit?.() ?? DEFAULT_WORKING_STEPS
    let working = 0
    const byTask = new Map<string, number>()
    const queued: { task: TaskRecord; round: RoundRecord }[] = []
    const now = this.now()
    for (const task of this.tasks.values()) {
      if (task.status !== 'running') continue
      if (task.circuitBreaker?.tripped) continue
      if (this.checkDurationBreaker(task, now)) {
        this.save(task)
        continue
      }
      for (const round of task.rounds) {
        if (round.pausedByCircuitBreaker) continue
        if (
          (WORKING.has(round.state) &&
            !round.awaitingUser &&
            !round.heldByUser &&
            !round.question) ||
          this.pendingDispatch.has(round.id)
        ) {
          working++
          byTask.set(task.id, (byTask.get(task.id) ?? 0) + 1)
        } else if (round.state === 'queued') {
          if (this.remoteDeferred && round.hostId) continue
          queued.push({ task, round })
        }
      }
    }
    queued.sort((a, b) => a.round.queuedAt - b.round.queuedAt)
    for (const { task, round } of queued) {
      if (working >= limit) break
      const own = byTask.get(task.id) ?? 0
      if (own >= effectiveTaskParallelLimit(task.workflow, limit)) continue
      working++
      byTask.set(task.id, own + 1)
      round.state = 'starting'
      this.save(task)
      void this.launch(task.id, round.id)
    }
  }

  /** Makes the round's folder and session; failures leave it stuck for the user. */
  private async launch(taskId: string, roundId: string): Promise<void> {
    const initial = await this.locked(() => {
      const found = this.roundOf(taskId, roundId)
      if (!found) return null
      const { task, round } = found
      if (!this.isStartingRound(taskId, roundId, task, round)) {
        this.pauseStartingRoundOnBreaker(task, round)
        return null
      }
      return { task, round, isRemote: Boolean(round.hostId) }
    })
    if (!initial) return
    const { task, round } = initial
    if (initial.isRemote) {
      await this.launchRemote(taskId, roundId)
      return
    }
    let createdLaneWorktree: {
      projectPath: string
      lane: LaneRecord
      worktree: WorktreeRecord
    } | null = null
    try {
      const lanePrep = await this.prepareLaneForLaunch(taskId, roundId, task, round)
      if (!lanePrep.ok) return
      const prepared = lanePrep.prepared
      createdLaneWorktree = lanePrep.created
      const merged = await this.mergeArrivalsForLaunch(taskId, roundId, task, round)
      if (!merged) return
      // A retried round keeps its first record, so what it changed before the retry still counts.
      const firstBase = round.pathBase
      const pathBase = firstBase ?? (await this.recordPathBase(task, round))
      const localResolveAttachment = await this.resolveLocalPromptAttachments(
        taskId,
        roundId,
        task,
        round,
      )
      const promptOptions = localResolveAttachment
        ? { resolveAttachment: localResolveAttachment }
        : undefined

      let delivery: StepSendDelivery = 'sent'
      let delivered = false
      let dropped = false
      let sessionId: string | null = null
      let createdSummary: SessionSummary | null = null
      let cancelledDuringStart = false

      const dispatchPlan = await this.locked(async () => {
        if (!this.isStartingRound(taskId, roundId, task, round)) {
          this.pauseStartingRoundOnBreaker(task, round)
          return { kind: 'abort' as const }
        }
        const lane = task.lanes.find((l) => l.id === round.lane)!
        const where = {
          folder: lane.worktree ? worktreeWorkDir(lane.worktree) : task.projectPath,
          branch: lane.worktree?.branch ?? null,
        }
        // Before the prompt goes, so what the agent writes counts as this round's.
        round.startedAt = this.now()
        if (pathBase && !round.pathBase) {
          round.pathBase = pathBase
          this.save(task)
        }
        const existingSessionId = round.sessionId
        if (existingSessionId && this.deps.sessions.has(existingSessionId)) {
          this.bySession.set(existingSessionId, { taskId, roundId })
          this.deps.sessions.updateTaskMeta?.(existingSessionId, {
            round: round.n,
            taskTitle: task.title,
            ...(task.outside ? { outside: true as const } : {}),
          })
          this.deps.events.sessionBound?.(existingSessionId)
          // A session made for this round before a restart may never have had its first message.
          const own = !task.rounds.some((r) => r !== round && r.sessionId === existingSessionId)
          const structured =
            round.structuredReport === true ||
            this.deps.sessions.usesStructuredReport?.(existingSessionId) === true
          if (structured) round.structuredReport = true
          const text = structured
            ? own
              ? localStructuredStepPrompt(task, round, where, promptOptions)
              : localStructuredAgainPrompt(task, round, where, promptOptions)
            : own
              ? stepPrompt(task, round, where, promptOptions)
              : againPrompt(task, round, where, promptOptions)
          return { kind: 'reuse' as const, reusedId: existingSessionId, text }
        }
        const step = stepOf(task.workflow, round.stepId)!
        const pool = this.poolFor(task, step)
        if (pool !== null && round.by) {
          const currentAgents = this.deps.agents()
          const targetAgent = currentAgents.find((a) => a.id === round.by!.agentId)
          const concrete = resolveConcretePick(round.by, this.inheritedPick(task), targetAgent)
          const isExplicitPin =
            round.pickedBy.kind === 'task_pin' || round.pickedBy.kind === 'workflow_pin'
          const permitted = isPoolPickUsable({
            agent: targetAgent,
            concrete,
            step,
            pool,
            allowed:
              isExplicitPin ||
              (targetAgent !== undefined &&
                this.deps.library.autoPick(targetAgent.id, targetAgent.apiKey).allowed),
          })
          if (!permitted) {
            round.startedAt = null
            if (refusedBefore(task, round)) {
              // Choosing again gave the same: stop here, or it would be queued without end.
              const who = targetAgent?.name ?? concrete.agentId
              this.stick(round, 'start_failed', `${who} cannot run ${concrete.model} here.`)
            } else {
              round.state = 'stopped'
              round.endedAt ??= this.now()
              task.waiting.push({
                stepId: round.stepId,
                since: this.now(),
                arrivals: [...new Set([round.lane, ...(round.merge?.lanes ?? [])])],
                sentBack: round.sentBack,
                retryNote: round.retryNote,
                ...(round.userInput ? { userInput: structuredClone(round.userInput) } : {}),
                blocked: null,
                picker: null,
              })
              this.advance(task)
            }
            this.save(task)
            this.pump()
            return { kind: 'abort' as const }
          }
          if (
            concrete.model !== round.by.model ||
            concrete.effort !== round.by.effort ||
            (concrete.fast ?? null) !== (round.by.fast ?? null) ||
            (concrete.serviceTier ?? null) !== (round.by.serviceTier ?? null)
          ) {
            round.by = concrete
          }
        }
        const inherited = this.inheritedPick(task)
        const useFirstOptions =
          round.pickedBy.kind === 'first' &&
          round.by!.agentId === task.first.agentId &&
          round.by!.model === inherited.model &&
          round.by!.effort === inherited.effort &&
          !round.by!.serviceTier &&
          (round.by!.fast ?? null) === (inherited.fast ?? null)
        const stepPermission = await this.stepPermissionOf(task, round.stepId, round.by!.agentId)
        const options = useFirstOptions ? { ...task.first.options } : this.deps.optionsOf(round.by!)
        const params: TaskStepStart = {
          agentId: round.by!.agentId,
          projectPath: task.projectPath,
          worktree: lane.worktree,
          prepare: prepared,
          options,
          ...(stepPermission ? { permission: { ...stepPermission } } : {}),
          prompt: stepPrompt(task, round, where, promptOptions),
          fallbackPrompt: localStructuredStepPrompt(task, round, where, promptOptions),
          title: round.generatedTitle ?? this.stepFallbackTitle(task, round),
          task: this.buildStepTaskRef(task, round),
          ...(step.role === undefined ? {} : { role: step.role }),
          ...(step.allowedPaths && step.allowedPaths.length > 0
            ? { allowedPaths: [...step.allowedPaths] }
            : {}),
        }
        return { kind: 'create' as const, params }
      })

      if (dispatchPlan.kind === 'abort') {
        await this.cleanupAbortedLaunchWorktree(taskId, task, createdLaneWorktree)
        return
      }

      if (dispatchPlan.kind === 'reuse') {
        const reusedId = dispatchPlan.reusedId
        sessionId = reusedId
        const due = () =>
          !this.closed &&
          this.tasks.get(taskId) === task &&
          task.status === 'running' &&
          !task.circuitBreaker?.tripped &&
          !round.pausedByCircuitBreaker &&
          (round.state === 'starting' || round.state === 'queued') &&
          this.roundOfSession(reusedId)?.round === round
        // What the turns ahead of a queued prompt change is not this round's, so its files are
        // recorded anew as the prompt leaves the queue.
        let recording = 0
        let queuedBase: RoundRecord['pathBase']
        const applyBase = () => {
          if (queuedBase && this.tasks.get(taskId) === task) round.pathBase = queuedBase
        }
        const beforeDelivery = async () => {
          const own = ++recording
          queuedBase = undefined
          try {
            const base = await this.recordPathBase(task, round)
            if (own !== recording) return
            queuedBase = base
            if (delivered) {
              applyBase()
              this.save(task)
            }
          } catch (error) {
            // Still in the queue: it is recorded again when the prompt leaves it.
            if (own === recording && delivered) {
              await this.locked(() => {
                if (
                  this.closed ||
                  this.tasks.get(taskId) !== task ||
                  task.status !== 'running' ||
                  !(WORKING.has(round.state) || round.state === 'queued')
                ) {
                  return
                }
                delete round.pathBase
                this.stick(round, 'start_failed', (error as Error).message)
                this.save(task)
                this.pump()
              })
            }
            throw error
          }
        }
        const onDelivered = () => {
          delivered = true
          applyBase()
          if (!this.pendingDispatch.has(round.id)) return
          const startedAt = this.now()
          this.deliveredDispatch.add(round.id)
          // Transition inside `this.locked` so any prior turn's `turnEnded` already queued on the
          // lock still sees `round.state === 'queued'` and does not send a spurious reminder.
          void this.locked(() => {
            this.deliveredDispatch.delete(round.id)
            if (
              !this.pendingDispatch.delete(round.id) ||
              this.closed ||
              this.tasks.get(taskId) !== task ||
              task.status !== 'running' ||
              task.circuitBreaker?.tripped ||
              round.pausedByCircuitBreaker ||
              round.state !== 'queued'
            ) {
              return
            }
            round.state = 'working'
            round.startedAt = startedAt
            this.save(task)
            this.stepEvent(task, round, 'started')
          })
        }
        const onDropped = () => {
          dropped = true
          if (!this.pendingDispatch.delete(round.id)) return
          void this.locked(() => {
            if (
              this.closed ||
              this.tasks.get(taskId) !== task ||
              task.status !== 'running' ||
              task.circuitBreaker?.tripped ||
              round.pausedByCircuitBreaker ||
              round.state !== 'queued'
            ) {
              return
            }
            this.stick(
              round,
              'start_failed',
              'The queued round prompt was removed before delivery.',
            )
            this.save(task)
            this.pump()
          })
        }
        const result = await this.deps.sessions.send(reusedId, dispatchPlan.text, due, {
          wakeInterruptible: true,
          ...(pathBase && !firstBase ? { beforeDelivery } : {}),
          onDelivered,
          onDropped,
        })
        delivery = result ?? 'sent'
      } else {
        const summary = await this.deps.sessions.createStep(dispatchPlan.params)
        createdSummary = summary
        sessionId = summary.id
        cancelledDuringStart =
          summary.status === 'ready' && summary.lastTurn?.reason === 'cancelled'
      }

      let orphanSessionToDelete: string | null = null
      let shouldCleanupWorktree = false
      await this.locked(() => {
        const taskPresent = this.tasks.get(taskId) === task
        const active = this.isStartingRound(taskId, roundId, task, round)
        if (!active) {
          // Cancelled, ended, deleted, paused by circuit breaker or sent back while starting.
          this.pendingDispatch.delete(round.id)
          this.deliveredDispatch.delete(round.id)
          this.resumedFromStuck.delete(round.id)
          if (
            taskPresent &&
            !this.closed &&
            task.status === 'running' &&
            task.circuitBreaker?.tripped &&
            round.state === 'starting'
          ) {
            if (createdSummary) {
              round.sessionId = createdSummary.id
              if (this.deps.sessions.usesStructuredReport?.(createdSummary.id) === true) {
                round.structuredReport = true
              }
              this.bySession.set(createdSummary.id, { taskId, roundId })
              this.deps.events.sessionBound?.(createdSummary.id)
            }
            if (sessionId) {
              void this.deps.sessions.cancel(sessionId).catch(() => {})
              this.deps.sessions.withdrawPending(sessionId)
            }
            round.state = 'working'
            round.pausedByCircuitBreaker = true
            this.save(task)
            return
          }
          if (sessionId) {
            void this.deps.sessions.cancel(sessionId).catch(() => {})
            this.deps.sessions.withdrawPending(sessionId)
            const unattachedNew = createdSummary !== null && round.sessionId !== sessionId
            if (!taskPresent || unattachedNew) {
              this.deleteBySessionIfMatch(sessionId, taskId, roundId)
            }
            if (createdSummary !== null && (!taskPresent || unattachedNew)) {
              orphanSessionToDelete = sessionId
            }
          }
          if (createdLaneWorktree && (!taskPresent || task.status !== 'running')) {
            if (taskPresent && createdLaneWorktree.lane.state === 'open') {
              createdLaneWorktree.lane.state = 'abandoned'
            }
            shouldCleanupWorktree = true
          }
          return
        }
        if (createdSummary) {
          round.sessionId = createdSummary.id
          if (this.deps.sessions.usesStructuredReport?.(createdSummary.id) === true) {
            round.structuredReport = true
          }
          this.bySession.set(createdSummary.id, { taskId, roundId })
          this.deps.events.sessionBound?.(createdSummary.id)
        }
        // The round has not started, so its files are recorded when it does.
        if ((delivery === 'queued' || delivery === 'dropped') && !delivered && !firstBase) {
          delete round.pathBase
        }
        if (delivery === 'queued' && !delivered) {
          if (dropped) {
            round.startedAt = null
            this.stick(
              round,
              'start_failed',
              'The queued round prompt was removed before delivery.',
            )
            this.save(task)
            this.pump()
            return
          }
          // Start prompt is queued behind real non-sleep work in the reused session; reflect
          // queued/waiting rather than active execution until the prompt is actually delivered.
          round.state = 'queued'
          round.startedAt = null
          this.pendingDispatch.add(round.id)
          this.save(task)
          return
        }
        if (delivery === 'dropped' && !delivered) {
          round.startedAt = null
          this.stick(round, 'start_failed', 'The round prompt could not be delivered.')
          this.save(task)
          this.pump()
          return
        }
        if (cancelledDuringStart) {
          // Session was cancelled during startup; settle directly to stuck instead of idle working.
          this.stick(round, 'no_report', null)
          this.save(task)
          this.pump()
          return
        }
        round.state = 'working'
        round.startedAt ??= this.now()
        this.save(task)
        this.stepEvent(task, round, 'started')
      })
      if (orphanSessionToDelete) {
        await this.deps.sessions.delete(orphanSessionToDelete).catch((error: unknown) => {
          this.deps.log(
            'warn',
            `Could not delete orphaned step session: ${(error as Error).message}`,
          )
        })
      }
      if (shouldCleanupWorktree) {
        await this.cleanupAbortedLaunchWorktree(taskId, task, createdLaneWorktree)
      }
    } catch (error) {
      let shouldCleanupWorktree = false
      await this.locked(() => {
        const taskPresent = this.tasks.get(taskId) === task
        if (!this.isStartingRound(taskId, roundId, task, round)) {
          this.pauseStartingRoundOnBreaker(task, round)
          if (createdLaneWorktree && (!taskPresent || task.status !== 'running')) {
            if (taskPresent && createdLaneWorktree.lane.state === 'open') {
              createdLaneWorktree.lane.state = 'abandoned'
            }
            shouldCleanupWorktree = true
          }
          return
        }
        round.startedAt = null
        this.stick(round, 'start_failed', (error as Error).message)
        this.save(task)
        this.pump()
      })
      if (shouldCleanupWorktree) {
        await this.cleanupAbortedLaunchWorktree(taskId, task, createdLaneWorktree)
      }
    }
  }

  private async cleanupAbortedLaunchWorktree(
    taskId: string,
    task: TaskRecord,
    created: { projectPath: string; lane: LaneRecord; worktree: WorktreeRecord } | null,
  ): Promise<void> {
    if (!created) return
    if (this.tasks.get(taskId) !== task) {
      await this.branches.cleanOne(task, created.lane, created.worktree)
    } else if (task.status !== 'running') await this.branches.clean(task)
  }

  private stepEvent(task: TaskRecord, round: RoundRecord, event: 'started' | 'ended'): void {
    const step = stepOf(task.workflow, round.stepId)
    this.deps.events.step?.(event, {
      taskId: task.id,
      title: task.title,
      workflowName: task.workflowName,
      projectPath: task.projectPath,
      stepId: round.stepId,
      stepName: step?.name ?? round.stepId,
      round: round.n,
      agentId: round.by?.agentId ?? null,
      outcome: event === 'ended' ? round.outcome : null,
    })
  }

  /** 分叉出并行 lane 时计算起点基线：多仓库逐仓校验 HEAD 后采用共享分支名，单仓库保留原 OID 语义。 */
  private async laneBaseForSplit(worktree: WorktreeRecord): Promise<string | null> {
    if (!isMultiRepoWorktree(worktree)) {
      return this.deps.git.head(worktree.path)
    }
    const branch = worktree.branch.trim()
    if (!branch) return null
    for (const entry of worktree.repositories) {
      const head = await this.deps.git.head(entry.path)
      if (!head) return null
    }
    return branch
  }

  /** Records the files before a step with `allowed_paths` works; undefined where nothing can be. */
  private async recordPathBase(
    task: TaskRecord,
    round: RoundRecord,
  ): Promise<PathBase[] | undefined> {
    if (!stepOf(task.workflow, round.stepId)?.allowedPaths?.length) return undefined
    const worktree = task.lanes.find((l) => l.id === round.lane)?.worktree ?? null
    const folder = worktree ? worktreeWorkDir(worktree) : task.projectPath
    const bases = await recordStepFiles(this.deps.git, folder, worktree)
    if (bases === null) {
      this.deps.log(
        'warn',
        `Changed files are not checked against allowed_paths outside Git: task=${task.id} step=${round.stepId}`,
      )
      return undefined
    }
    return bases
  }

  /**
   * The step's `allowed_paths` and, where rounds share its folder, those of the rounds `shares`
   * accepts that ran at the same time, so another's own paths are not held against it.
   */
  private allowedEntries(
    task: TaskRecord,
    round: RoundRecord,
    shares: (other: RoundRecord) => boolean,
  ): string[] {
    const entries = [...(stepOf(task.workflow, round.stepId)?.allowedPaths ?? [])]
    const since = round.startedAt ?? round.queuedAt
    for (const other of task.rounds) {
      if (other.id === round.id || other.startedAt === null || !shares(other)) continue
      if (other.endedAt !== null && other.endedAt < since) continue
      entries.push(...(stepOf(task.workflow, other.stepId)?.allowedPaths ?? []))
    }
    return [...new Set(entries)]
  }

  /** The files the round changed that its `allowed_paths` do not cover. */
  private async outsideFiles(
    task: TaskRecord,
    round: RoundRecord,
    signal?: AbortSignal,
  ): Promise<OutsideFiles> {
    const allowed = stepOf(task.workflow, round.stepId)?.allowedPaths ?? []
    const bases = round.pathBase
    if (!bases || allowed.length === 0) return { files: [], error: null }
    const worktree = task.lanes.find((l) => l.id === round.lane)?.worktree ?? null
    // Parallel steps share the project folder without a worktree.
    const entries = this.allowedEntries(task, round, (other) => !worktree && !other.hostId)
    // Kettu asked the step to resolve these.
    const folder = worktree ? worktreeWorkDir(worktree) : task.projectPath
    const conflicts = new Set(
      (round.merge?.conflicts ?? []).map((file) =>
        path.relative(folder, path.join(worktree?.path ?? folder, file)).replace(/\\/g, '/'),
      ),
    )
    try {
      const files = await stepFilesOutside(this.deps.git, bases, entries, conflicts, signal)
      return { files, error: null }
    } catch (error) {
      return { files: [], error: (error as Error).message || 'git failed' }
    }
  }

  /**
   * Asks the paired computer which files a round there changed outside its `allowed_paths`. Null
   * when that computer cannot tell, and the step goes on unchecked.
   */
  private async remoteOutsideFiles(
    task: TaskRecord,
    round: RoundRecord,
  ): Promise<RemoteOutsideFiles | null> {
    const { hostId, sessionId } = round
    if (!hostId || !sessionId) return null
    if (!stepOf(task.workflow, round.stepId)?.allowedPaths?.length) return null
    const folder = round.projectPath ? repoKey(round.projectPath) : null
    const allowedPaths = this.allowedEntries(
      task,
      round,
      (other) =>
        other.hostId === hostId &&
        folder !== null &&
        Boolean(other.projectPath) &&
        repoKey(other.projectPath!) === folder,
    ).slice(0, MAX_CHECKED_STEP_PATHS)
    const answer = await this.callRemote(
      { kind: 'check_step_paths', hostId, sessionId, allowedPaths },
      this.remotePathsTimeoutMs(),
    )
    if (!answer.ok) {
      return { files: [], error: answer.message, offline: answer.code === 'offline' }
    }
    const checked = parseRemoteStepPaths(answer.data)
    if (checked?.recorded) {
      return { files: checked.files, more: checked.more, error: checked.error, offline: false }
    }
    this.deps.log(
      'warn',
      `Changed files are not checked against allowed_paths: ${
        checked
          ? 'the paired computer has no record of the files before the step, as outside Git'
          : 'the paired computer runs a Kettu that cannot report them'
      }: task=${task.id} step=${round.stepId} host=${hostId}`,
    )
    return null
  }

  /** Stops the workflow at a step that changed files outside its `allowed_paths`, naming them. */
  private stickOutside(task: TaskRecord, round: RoundRecord, outside: OutsideFiles): string {
    const { files } = outside
    const more = Math.max(files.length - MAX_OUTSIDE_LISTED, 0) + (outside.more ?? 0)
    const listed = [...files.slice(0, MAX_OUTSIDE_LISTED), ...(more > 0 ? [`+${more}`] : [])]
    // Retry must go through the step again, not finish an end these files were never checked for.
    this.dropEnding(task, round)
    this.stick(round, 'paths_outside', listed.join('\n'))
    this.save(task)
    this.pump()
    return listed.join(', ')
  }

  /** Makes a parallel branch's worktree when its first step starts, re-checking launch state under the lock. */
  private async prepareLaneForLaunch(
    taskId: string,
    roundId: string,
    task: TaskRecord,
    round: RoundRecord,
  ): Promise<
    | { ok: false }
    | {
        ok: true
        prepared: boolean
        created: { projectPath: string; lane: LaneRecord; worktree: WorktreeRecord } | null
      }
  > {
    const repaired = await repairMissingLaneWorktree({
      taskId,
      roundId,
      task,
      round,
      mainLaneId: MAIN,
      worktrees: this.deps.worktrees,
      isGitRepo: (projectPath) => this.deps.git.isRepo(projectPath),
      locked: (fn) => this.locked(fn),
      isStartingRound: () => this.isStartingRound(taskId, roundId, task, round),
      pauseStartingRoundOnBreaker: () => this.pauseStartingRoundOnBreaker(task, round),
      save: () => this.save(task),
      log: (level, message) => this.deps.log(level, message),
    })
    if (repaired.kind === 'abort') return { ok: false }
    if (repaired.kind === 'recreated_main') {
      return { ok: true, prepared: true, created: repaired.created }
    }
    const plan = await this.locked(
      ():
        | { kind: 'abort' }
        | { kind: 'ready'; prepared: boolean }
        | {
            kind: 'create'
            projectPath: string
            laneId: string
            branch: string
            text: string
            laneBase: string | null
            parentWorktree: WorktreeRecord | null
          } => {
        if (!this.isStartingRound(taskId, roundId, task, round)) {
          this.pauseStartingRoundOnBreaker(task, round)
          return { kind: 'abort' }
        }
        if (round.hostId) return { kind: 'ready', prepared: false }
        const lane = task.lanes.find((l) => l.id === round.lane)
        const main = task.lanes.find((l) => l.id === MAIN)!
        if (!lane || lane.id === MAIN) {
          return {
            kind: 'ready',
            prepared: !task.rounds.some((r) => r !== round && r.startedAt !== null),
          }
        }
        if (lane.worktree || !main.worktree || !this.deps.worktrees) {
          return { kind: 'ready', prepared: false }
        }
        const parent = task.lanes.find((l) => l.id === lane.parent) ?? main
        const n = task.lanes.filter((l) => l.id.startsWith(`${round.stepId}~`)).length
        const branch = `${main.worktree.branch}-${round.stepId}${n > 1 ? `-${n}` : ''}`
        const text = `${task.title} ${round.stepId}`
        return {
          kind: 'create',
          projectPath: task.projectPath,
          laneId: lane.id,
          branch,
          text,
          laneBase: lane.base,
          parentWorktree: parent.worktree ? structuredClone(parent.worktree) : null,
        }
      },
    )
    if (plan.kind === 'abort') return { ok: false }
    if (plan.kind === 'ready') return { ok: true, prepared: plan.prepared, created: null }

    const worktrees = this.deps.worktrees!
    let createdWorktree: WorktreeRecord
    if (isMultiRepoWorktree(plan.parentWorktree)) {
      for (const entry of plan.parentWorktree.repositories) {
        const head = await this.deps.git.head(entry.path)
        if (!head) throw new Error(t('tasks.noCommit'))
      }
      const base = plan.parentWorktree.branch.trim()
      if (!base) throw new Error(t('tasks.noCommit'))
      createdWorktree = await worktrees.create(plan.projectPath, {
        base,
        branch: plan.branch,
        repositories: plan.parentWorktree.repositories.map((entry) => entry.repo),
        text: plan.text,
      })
    } else {
      const base =
        plan.laneBase ?? (await this.deps.git.head(plan.parentWorktree?.path ?? plan.projectPath))
      if (!base) throw new Error(t('tasks.noCommit'))
      createdWorktree = await worktrees.create(plan.projectPath, {
        base,
        branch: plan.branch,
        text: plan.text,
      })
    }

    const attached = await this.locked((): LaneRecord | null => {
      if (!this.isStartingRound(taskId, roundId, task, round)) {
        this.pauseStartingRoundOnBreaker(task, round)
        return null
      }
      const lane = task.lanes.find((l) => l.id === plan.laneId)
      if (!lane || lane.worktree) return null
      lane.worktree = createdWorktree
      this.save(task)
      return lane
    })

    if (!attached) {
      const target = { projectPath: plan.projectPath, record: createdWorktree, into: [] }
      const result = await worktrees.remove(target, 'delete')
      if (!result.removed) {
        this.deps.log('warn', `Kept a cancelled lane worktree at ${createdWorktree.path}`)
      }
      return { ok: false }
    }

    return {
      ok: true,
      prepared: true,
      created: { projectPath: plan.projectPath, lane: attached, worktree: createdWorktree },
    }
  }

  /** Merges joining arrival branches during `launch()`, mutating task state only inside `this.locked()`. */
  private async mergeArrivalsForLaunch(
    taskId: string,
    roundId: string,
    task: TaskRecord,
    round: RoundRecord,
  ): Promise<boolean> {
    let initialized = false
    for (;;) {
      const step = await this.locked(
        ():
          | { kind: 'done' }
          | { kind: 'abort' }
          | {
              kind: 'merge'
              laneId: string
              into: WorktreeRecord
              source: WorktreeRecord
              branch: string
            } => {
          if (!this.isStartingRound(taskId, roundId, task, round)) {
            this.pauseStartingRoundOnBreaker(task, round)
            return { kind: 'abort' }
          }
          if (!round.merge || round.merge.lanes.length === 0) {
            if (initialized) this.save(task)
            return { kind: 'done' }
          }
          const into = task.lanes.find((l) => l.id === round.lane)
          if (!into?.worktree) {
            round.merge = null
            this.save(task)
            return { kind: 'done' }
          }
          if (!initialized) {
            round.merge.conflicts = []
            round.merge.error = null
            initialized = true
          }
          while (round.merge.lanes.length > 0) {
            const laneId = round.merge.lanes[0]!
            const lane = task.lanes.find((l) => l.id === laneId)
            const source = lane?.worktree
            const branch = source?.branch
            if (
              !lane ||
              !source ||
              !branch ||
              lane.state === 'merged' ||
              lane.state === 'removed'
            ) {
              round.merge.lanes = round.merge.lanes.filter((id) => id !== laneId)
              continue
            }
            return { kind: 'merge', laneId, into: into.worktree, source, branch }
          }
          this.save(task)
          return { kind: 'done' }
        },
      )
      if (step.kind === 'done') return true
      if (step.kind === 'abort') return false

      const result = await this.withWorktreeMergeLock(worktreeKey(step.into), async () => {
        const mergeResult = await mergeWorktreeBranch(
          this.deps.git,
          step.into,
          step.source,
          `Merge ${step.branch}`,
          this.closeController.signal,
        )
        if (
          !mergeResult.merged &&
          mergeResult.error !== null &&
          !this.closeController.signal.aborted
        ) {
          // A retriggered or restarted launch may encounter an already-staged MERGE_HEAD.
          const mergeState = await worktreeMergeState(
            this.deps.git,
            step.into,
            this.closeController.signal,
          )
          if (mergeState.merging || mergeState.conflicts.length > 0) {
            return { merged: false, conflicts: mergeState.conflicts, error: null }
          }
        }
        return mergeResult
      })

      const outcome = await this.locked(async (): Promise<'continue' | 'done' | 'abort'> => {
        if (!this.isStartingRound(taskId, roundId, task, round)) {
          this.pauseStartingRoundOnBreaker(task, round)
          return 'abort'
        }
        const lane = task.lanes.find((l) => l.id === step.laneId)
        if (!round.merge) return 'done'
        if (result.merged) {
          if (lane) lane.state = 'merged'
          round.merge.lanes = round.merge.lanes.filter((id) => id !== step.laneId)
          await this.relocateMergedDeliverables(
            task,
            step.source,
            step.into,
            this.closeController.signal,
          )
          if (!this.isStartingRound(taskId, roundId, task, round)) {
            this.pauseStartingRoundOnBreaker(task, round)
            return 'abort'
          }
          this.save(task)
          return 'continue'
        }
        // Keep the conflicting lane open and queued until its merge commit is verified.
        round.merge.conflicts = result.conflicts
        round.merge.error = result.error
        if (result.error !== null) {
          this.stick(round, 'merge_failed', result.error)
          this.save(task)
          this.pump()
          return 'abort'
        }
        this.save(task)
        return 'done'
      })
      if (outcome === 'done') return true
      if (outcome === 'abort') return false
    }
  }

  /** Merges the branches that join at the round into its folder under `this.locked()`; false when it cannot go on. */
  private async mergeArrivals(
    task: TaskRecord,
    round: RoundRecord,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!round.merge || round.merge.lanes.length === 0) return true
    const into = task.lanes.find((l) => l.id === round.lane)
    if (!into?.worktree) {
      round.merge = null
      return true
    }
    const targetWorktree = into.worktree
    const lockKey = worktreeKey(targetWorktree)
    round.merge.conflicts = []
    round.merge.error = null
    for (const laneId of [...round.merge.lanes]) {
      if (signal?.aborted) return false
      const lane = task.lanes.find((l) => l.id === laneId)
      const source = lane?.worktree
      const branch = source?.branch
      if (!lane || !source || !branch || lane.state === 'merged' || lane.state === 'removed') {
        round.merge.lanes = round.merge.lanes.filter((id) => id !== laneId)
        continue
      }
      const result = await this.withWorktreeMergeLock(lockKey, () => {
        if (signal?.aborted) {
          return Promise.resolve({
            merged: false,
            conflicts: [],
            error: 'The command was aborted',
          })
        }
        return mergeWorktreeBranch(this.deps.git, targetWorktree, source, `Merge ${branch}`, signal)
      })
      if (signal?.aborted) return false
      if (result.merged) {
        lane.state = 'merged'
        round.merge.lanes = round.merge.lanes.filter((id) => id !== laneId)
        await this.relocateMergedDeliverables(task, source, targetWorktree, signal)
        if (signal?.aborted) return false
        this.save(task)
        continue
      }
      // Keep the conflicting lane open and queued until its merge commit is verified.
      round.merge.conflicts = result.conflicts
      round.merge.error = result.error
      if (result.error !== null) {
        this.stick(round, 'merge_failed', result.error)
        this.save(task)
        this.pump()
        return false
      }
      break
    }
    if (signal?.aborted) return false
    this.save(task)
    return true
  }

  private isDescendantLane(task: TaskRecord, laneId: string, ancestorId: string): boolean {
    let cur = task.lanes.find((l) => l.id === laneId)
    const seen = new Set<string>()
    while (cur?.parent && !seen.has(cur.id)) {
      seen.add(cur.id)
      if (cur.parent === ancestorId) return true
      cur = task.lanes.find((l) => l.id === cur!.parent)
    }
    return false
  }

  /** Relocates verified file deliverables inside a merged branch worktree to the target worktree. */
  private async relocateMergedDeliverables(
    task: TaskRecord,
    source: WorktreeRecord,
    target: WorktreeRecord,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (signal?.aborted) return false
    const mappings = worktreePathMappings(source, target)
    if (mappings.length === 0) return false
    const sourceKey = worktreeKey(source)
    const otherRoots: WorktreePathMapping[] = []
    for (const lane of task.lanes) {
      if (!lane.worktree || worktreeKey(lane.worktree) === sourceKey) continue
      otherRoots.push(...worktreeRootsOf(lane.worktree))
    }
    let realMappingsPromise: Promise<WorktreePathMapping[]> | null = null
    const getRealMappings = (): Promise<WorktreePathMapping[]> => {
      realMappingsPromise ??= resolveRealMappings(mappings)
      return realMappingsPromise
    }
    let changed = false
    for (const round of task.rounds) {
      if (signal?.aborted) return changed
      if (round.hostId || !round.deliverables || round.deliverables.length === 0) continue
      for (const item of round.deliverables) {
        if (signal?.aborted) return changed
        if (item.kind !== 'file') continue
        const candidate = await relocateWorktreeFile(
          item.path,
          mappings,
          otherRoots,
          getRealMappings,
        )
        if (signal?.aborted) return changed
        if (!candidate || candidate === item.path || candidate.length > DELIVERABLE_PATH_CHARS) {
          continue
        }
        if (!(await this.exists(candidate))) continue
        if (signal?.aborted) return changed
        item.path = candidate
        changed = true
      }
    }
    return changed
  }

  /** Relocates any remaining file deliverables from merged descendant lanes into `target`. */
  private async relocateDescendantMergedDeliverables(
    task: TaskRecord,
    targetLaneId: string,
    target: WorktreeRecord,
    signal?: AbortSignal,
  ): Promise<boolean> {
    let changed = false
    for (let i = task.lanes.length - 1; i >= 0; i--) {
      if (signal?.aborted) return changed
      const lane = task.lanes[i]!
      if (
        lane.id === MAIN ||
        lane.id === targetLaneId ||
        lane.state !== 'merged' ||
        !lane.worktree
      ) {
        continue
      }
      if (!this.isDescendantLane(task, lane.id, targetLaneId)) continue
      if (await this.relocateMergedDeliverables(task, lane.worktree, target, signal)) {
        changed = true
      }
    }
    return changed
  }

  /** Collects non-main lanes (the round's own plus pending join arrivals) to merge on `done`. */
  private lanesToMergeOnEnd(round: Pick<RoundRecord, 'lane' | 'merge'>): string[] {
    const lanes: string[] = []
    if (round.lane !== MAIN) lanes.push(round.lane)
    if (round.merge) {
      for (const laneId of round.merge.lanes) {
        if (laneId !== MAIN && !lanes.includes(laneId)) lanes.push(laneId)
      }
    }
    return lanes
  }

  // What a step's session hears.

  sessionCreated(sessionId: string, ref: SessionTaskRef): void {
    const found = this.roundOf(ref.taskId, ref.roundId)
    if (
      this.closed ||
      !found ||
      found.task.status !== 'running' ||
      found.round.state !== 'starting'
    ) {
      return
    }
    this.bySession.set(sessionId, { taskId: ref.taskId, roundId: ref.roundId })
    this.deps.events.sessionBound?.(sessionId)
    if (found.round.sessionId !== null) return
    found.round.sessionId = sessionId
    // Kept at once, so a restart before the step starts goes on in this session.
    this.save(found.task)
  }

  working(sessionId: string): boolean {
    const found = this.roundOfSession(sessionId)
    return (
      found !== null &&
      found.task.circuitBreaker?.tripped == null &&
      !found.round.pausedByCircuitBreaker &&
      !found.round.heldByUser &&
      (found.round.state === 'working' ||
        found.round.state === 'starting' ||
        this.deliveredDispatch.has(found.round.id))
    )
  }

  turnStarted(sessionId: string, turn: { byUser: boolean; text?: string | null }): void {
    void this.locked(() => {
      const found = this.roundOfSession(sessionId)
      if (!found || found.task.status !== 'running') return
      const { task, round } = found
      if (turn.byUser) this.answered(task, round, turn.text)
      if (task.circuitBreaker?.tripped || round.pausedByCircuitBreaker) return
      if (turn.byUser) {
        if (!this.answering.has(round.id)) {
          this.turnUserText.set(round.id, turn.text ?? null)
        }
      } else {
        this.userJoinedTurn.delete(round.id)
        this.turnUserText.delete(round.id)
      }
      if (this.resumeStuck(round, turn.byUser)) {
        delete round.awaitingUser
        this.pausedByQuestion.delete(round.id)
        this.save(task)
        return
      }
      if (round.awaitingUser) {
        // 新一轮对话开始，退出等待用户态并恢复运行态显示。
        delete round.awaitingUser
        this.save(task)
      }
      if (turn.byUser) return
      this.resumedFromStuck.delete(round.id)
      if (this.pausedByQuestion.delete(round.id) && round.reminded) {
        // The user's reply started a new turn, so it owes its report anew.
        round.reminded = false
        this.save(task)
      }
    })
  }

  userJoined(sessionId: string, text?: string | null): void {
    void this.locked(() => {
      const found = this.roundOfSession(sessionId)
      if (!found || found.task.status !== 'running') return
      const { task, round } = found
      if (this.answered(task, round, text)) return
      if (task.circuitBreaker?.tripped || round.pausedByCircuitBreaker) return
      if (round.state !== 'working' && round.state !== 'picking') return
      this.answering.delete(round.id)
      this.userJoinedTurn.set(round.id, text ?? null)
    })
  }

  /** The user replied to what the step asked, so the turn with the reply owes a report unless they stopped it. */
  private answered(task: TaskRecord, round: RoundRecord, text?: string | null): boolean {
    if (!takeAnswer(round)) return false
    if (isStopIntent(text)) {
      this.answering.delete(round.id)
      this.userJoinedTurn.set(round.id, text ?? null)
    } else if (!isInteractiveStep(task, round.stepId)) {
      this.answering.add(round.id)
    }
    this.save(task)
    return true
  }

  private clearRoundUserTracking(roundId: string): void {
    this.answering.delete(roundId)
    this.pausedByQuestion.delete(roundId)
    this.resumedFromStuck.delete(roundId)
    this.userJoinedTurn.delete(roundId)
    this.turnUserText.delete(roundId)
  }

  private resolveRoundFailedInbox(round: RoundRecord, label: string, outcome: string): void {
    const ids = roundInboxSessionIds(round)
    if (ids.length === 0) return
    this.deps.agentInbox?.resolveOpenForSessions?.(ids, {
      kinds: ['failed'],
      autoGeneratedOnly: true,
      label,
      outcome,
    })
  }

  private holdByUser(round: RoundRecord, kind: HeldByUser): void {
    round.heldByUser = kind
    round.limited = null
    round.reminded = false
    delete round.awaitingUser
    this.clearRoundUserTracking(round.id)
    this.resolveRoundFailedInbox(round, 'Stopped', 'Step held by user')
  }

  private resumeStuck(round: RoundRecord, byUser: boolean): boolean {
    const next =
      isReportStuck(round) || (byUser && isPathsStuck(round))
        ? ('working' as const)
        : isPickStuck(round)
          ? ('picking' as const)
          : null
    if (!next) return false
    const prev = round.stuck!
    resumeStuckRoundState(round, next, this.now())
    round.limited = null
    round.reminded = false
    delete round.awaitingUser
    delete round.heldByUser
    if (next === 'picking') round.picks!.refusals = 0
    if (byUser) this.resumedFromStuck.set(round.id, { ...prev })
    else this.resumedFromStuck.delete(round.id)
    return true
  }

  private turnEndHost() {
    return {
      answering: this.answering,
      pausedByQuestion: this.pausedByQuestion,
      resumedFromStuck: this.resumedFromStuck,
      userJoinedTurn: this.userJoinedTurn,
      turnUserText: this.turnUserText,
      holdByUser: (r: RoundRecord, kind: HeldByUser) => this.holdByUser(r, kind),
      stick: (r: RoundRecord, reason: StuckReason, detail: string | null) =>
        this.stick(r, reason, detail),
      stickMcpDisconnected: (t: TaskRecord, r: RoundRecord, err: string | null | undefined) =>
        this.stickMcpDisconnected(t, r, err),
      settleLocalStructuredTurn: (tid: string, rid: string, sid: string, output: string) =>
        void this.settleLocalStructuredTurn(tid, rid, sid, output),
      maybeGenerateStepTitle: (t: TaskRecord, r: RoundRecord, output: string) =>
        this.maybeGenerateStepTitle(t, r, output),
      finishUnreportedTurn: (t: TaskRecord, r: RoundRecord, sid: string) =>
        this.finishUnreportedTurn(t, r, sid),
      save: (t: TaskRecord) => this.save(t),
      pump: () => this.pump(),
    }
  }

  turnEnded(
    sessionId: string,
    turn: {
      byUser: boolean
      cancelled?: boolean
      cancelledByUser?: boolean
      userText?: string | null
      error?: string | null
      mcpDisconnected?: boolean
      limit?: StepLimit | null
      output?: string | null
      structuredReport?: boolean
    },
  ): void {
    const limit = turn.limit
    if (limit) {
      // The step did not stop by itself: it waits for the limit, as a step that cannot start does.
      void this.locked(() => {
        const found = this.roundOfSession(sessionId)
        if (!found || found.task.status !== 'running' || found.round.heldByUser !== undefined) {
          return
        }
        this.pausedByQuestion.delete(found.round.id)
        if (this.hold(found.round, limit)) this.save(found.task)
      })
      return
    }
    if (turn.byUser) {
      void this.locked(() => {
        const found = this.roundOfSession(sessionId)
        if (!found) return
        const { task, round } = found
        if (task.circuitBreaker?.tripped || round.pausedByCircuitBreaker) return
        if (round.question || this.answering.has(round.id)) {
          this.ownTurnEnded(sessionId, turn)
          return
        }
        settleUserTurnEnd(this.turnEndHost(), task, round, sessionId, turn)
      })
      return
    }
    void this.locked(() => this.ownTurnEnded(sessionId, turn))
  }

  /** The end of a turn that owes a report: the agent's own, or one that took the user's answer. */
  private ownTurnEnded(
    sessionId: string,
    turn: Parameters<TaskSessionHooks['turnEnded']>[1],
  ): void {
    const found = this.roundOfSession(sessionId)
    if (!found) return
    settleOwnTurnEnd(this.turnEndHost(), found.task, found.round, sessionId, turn)
  }

  /** Parses and validates a fenced `kettu-step-report` reply for a local step without Kettu MCP. */
  private async settleLocalStructuredTurn(
    taskId: string,
    roundId: string,
    sessionId: string,
    output: string,
  ): Promise<void> {
    const initial = await this.locked(() => {
      const found = this.roundOf(taskId, roundId)
      if (!found || found.task.status !== 'running' || found.round.state !== 'working') return null
      const step = stepOf(found.task.workflow, found.round.stepId)
      if (!step) return null
      const lane = found.task.lanes.find((l) => l.id === found.round.lane)
      return {
        projectPath: found.task.projectPath,
        baseFolder: lane?.worktree ? worktreeWorkDir(lane.worktree) : found.task.projectPath,
        step,
      }
    })
    if (!initial) return

    const question = questionIn(output)
    if (question) {
      await this.ask(sessionId, question)
      return
    }
    const parsed = parseRemoteStepReport(output)
    let prebuiltDocument: RoundRecord['document'] = null
    let documentError: string | null = null
    if (parsed.ok && initial.step.handIn === 'document' && parsed.document) {
      if (this.deps.documents.createFromRemote) {
        try {
          prebuiltDocument = await this.deps.documents.createFromRemote({
            projectPath: initial.projectPath,
            sessionId,
            title: parsed.document.title,
            content: parsed.document.content,
            note: parsed.note ?? undefined,
          })
        } catch (error) {
          documentError = `Could not save document artifact: ${(error as Error).message}`
        }
      } else {
        documentError = 'This host cannot store a structured document artifact.'
      }
    }

    // 在进入全局锁前完成本地结构化回报的交付物文件存在性校验，避免锁内阻塞磁盘 stat()。
    let precheckedDeliverables: PrecheckedReport['deliverables']
    if (parsed.ok && !documentError && parsed.deliverables && parsed.deliverables.length > 0) {
      const checked = await this.checkDeliverablesReadOnly(initial.baseFolder, parsed.deliverables)
      precheckedDeliverables = { baseFolder: initial.baseFolder, items: checked }
    }

    await this.locked(async () => {
      const found = this.roundOf(taskId, roundId)
      if (!found || found.task.status !== 'running' || found.round.state !== 'working') return
      const { task, round } = found
      const step = stepOf(task.workflow, round.stepId)!

      const sendStructuredReminder = (failures: readonly string[], detail: string | null) => {
        if (round.heldByUser !== undefined) return
        if (!round.reminded) {
          round.reminded = true
          this.save(task)
          const due = () =>
            task.status === 'running' &&
            round.state === 'working' &&
            round.reminded &&
            !round.asking &&
            this.roundOfSession(sessionId)?.round === round
          void this.message(sessionId, remoteReminderPrompt(step, failures), due)
        } else {
          this.stick(round, 'no_report', detail)
          this.save(task)
          this.pump()
        }
      }

      if (!parsed.ok && parsed.reason === 'missing' && step.interactive === true) {
        // 防御性兜底：交互式结构化步骤未附汇报块时保持等待用户对话态，不追促也不标 stuck。
        round.awaitingUser = true
        round.reminded = false
        this.save(task)
        this.pump()
        return
      }
      if (!parsed.ok || documentError) {
        const failureText = documentError ?? (parsed.ok ? '' : parsed.detail)
        sendStructuredReminder(failureText ? [failureText] : [], failureText || null)
        return
      }

      const reportResult = await this.applyReport(
        task,
        round,
        sessionId,
        {
          outcome: parsed.outcome,
          note: parsed.note,
          artifactId: prebuiltDocument?.artifactId ?? null,
          deliverables: parsed.deliverables,
        },
        {
          remote: false,
          structured: true,
          prebuiltDocument,
          prechecked: precheckedDeliverables ? { deliverables: precheckedDeliverables } : undefined,
        },
      )
      if (!reportResult.accepted && reportResult.next.kind !== 'stuck') {
        const failures = reportResult.checks.filter((c) => !c.ok).map((c) => c.detail ?? c.check)
        sendStructuredReminder(failures, failures.join('; ') || null)
      }
    })
  }

  private stickMcpDisconnected(
    task: TaskRecord,
    round: RoundRecord,
    error: string | null | undefined,
  ): void {
    this.pausedByQuestion.delete(round.id)
    this.resumedFromStuck.delete(round.id)
    this.stick(
      round,
      'start_failed',
      error?.trim() ||
        'Kettu MCP did not connect over HTTP in this session, so report_step was unavailable. Future sessions on this agent will use the stdio bridge; retry this step to open a fresh session.',
    )
    this.save(task)
    this.pump()
  }

  private finishUnreportedTurn(task: TaskRecord, round: RoundRecord, sessionId: string): void {
    const picking = round.state === 'picking'
    if (round.question) return
    if (!round.reminded) {
      round.reminded = true
      this.save(task)
      // Queued behind other messages, it may come after the step already reported, picked, or
      // opened another question.
      const state = round.state
      const due = () =>
        task.status === 'running' &&
        round.state === state &&
        round.reminded &&
        !round.asking &&
        this.roundOfSession(sessionId)?.round === round
      void this.message(sessionId, reminderPrompt(picking), due)
      return
    }
    this.stick(round, picking ? 'no_pick' : 'no_report', null)
    this.save(task)
    this.pump()
  }

  turnLimit(sessionId: string, limit: StepLimit | null): void {
    void this.locked(() => {
      const found = this.roundOfSession(sessionId)
      if (!found || found.task.status !== 'running') return
      const { task, round } = found
      if (limit) {
        if (this.hold(round, limit)) this.save(task)
      } else if (round.limited) {
        round.limited = null
        this.save(task)
      }
    })
  }

  /**
   * Holds a round whose session a used-up plan limit stopped, until it carries on; a round stuck
   * by that same turn ending without its report is held instead. False when it cannot be.
   */
  private hold(round: RoundRecord, limit: StepLimit): boolean {
    if (!round.by || round.question || round.heldByUser !== undefined) return false
    const stuckByTurn =
      round.state === 'stuck' &&
      (round.stuck?.reason === 'no_report' || round.stuck?.reason === 'no_pick')
    if (round.state !== 'working' && round.state !== 'picking' && !stuckByTurn) return false
    if (stuckByTurn) resumeStuckRoundState(round, round.picks ? 'picking' : 'working', this.now())
    // The turn after the limit owes its report anew, so a reminder still comes once.
    this.resumedFromStuck.delete(round.id)
    delete round.awaitingUser
    delete round.heldByUser
    round.reminded = false
    round.limited = {
      kind: 'limit',
      agentId: round.by.agentId,
      resetsAt: limit.continuesAt,
      ...(limit.continuePaused ? { continuePaused: { ...limit.continuePaused } } : {}),
      ...(limit.continuePaused && typeof limit.limitResetsAt === 'number'
        ? { limitResetsAt: limit.limitResetsAt }
        : {}),
    }
    return true
  }

  waiting(sessionId: string, waiting: boolean): void {
    void this.locked(() => {
      const found = this.roundOfSession(sessionId)
      if (!found) return
      const { task, round } = found
      if (waiting && (task.status !== 'running' || !WORKING.has(round.state))) return
      if (round.asking === waiting) return
      round.asking = waiting
      if (waiting) delete round.awaitingUser
      this.save(task)
      if (!waiting && this.pausedByQuestion.has(round.id)) {
        // settlePermission notifies waiting(false) synchronously before the async question handler's
        // microtask starts the reply turn via target.send(). Defer past the microtask queue so a
        // normal answer starts its turn without a spurious reminder, while skipping or cancelling
        // while idle still wakes the step.
        this.deferQuestionResume(sessionId, task.id, round.id)
      }
    })
  }

  private deferQuestionResume(sessionId: string, taskId: string, roundId: string): void {
    if (this.closed) return
    const handle = setImmediate(() => {
      this.deferredChecks.delete(handle)
      if (this.closed) return
      void this.locked(() => {
        const found = this.roundOf(taskId, roundId)
        if (!found) return
        const { task, round } = found
        if (
          !this.pausedByQuestion.delete(round.id) ||
          task.status !== 'running' ||
          (round.state !== 'working' && round.state !== 'picking') ||
          round.asking ||
          round.limited ||
          round.heldByUser !== undefined ||
          this.roundOfSession(sessionId)?.round !== round
        ) {
          return
        }
        if (round.state === 'working' && isInteractiveStep(task, round.stepId)) {
          // 交互式步骤关闭/跳过非阻塞提问卡后回到等待用户自由对话态，不发送催促 report_step 消息。
          this.resumedFromStuck.delete(round.id)
          round.awaitingUser = true
          round.reminded = false
          this.save(task)
          this.pump()
          return
        }
        if (
          this.resumedFromStuck.has(round.id) ||
          this.userJoinedTurn.has(round.id) ||
          this.turnUserText.has(round.id)
        ) {
          const text = this.userJoinedTurn.get(round.id) ?? this.turnUserText.get(round.id)
          this.holdByUser(round, heldByUserForText(text))
          this.save(task)
          this.pump()
          return
        }
        this.finishUnreportedTurn(task, round, sessionId)
      })
    })
    this.deferredChecks.add(handle)
  }

  sessionAgentChanged(
    sessionId: string,
    agentId: AgentId,
    options: Record<string, string | boolean>,
  ): void {
    void this.locked(() => {
      const found = this.roundOfSession(sessionId)
      if (!found) return
      const { task, round } = found
      // 已结束的轮次保留其完成时的执行者，仅对尚未结束（含执行中、等待或卡住）的轮次同步切换。
      if (!LIVE.has(round.state)) return
      const nextPick = this.deps.pickOf(agentId, options)
      const nextBy: StepPick = {
        ...nextPick,
        ...(round.by?.host ? { host: round.by.host } : {}),
        ...(round.by?.project !== undefined ? { project: round.by.project } : {}),
      }
      const byChanged = !samePick(round.by, nextBy)
      const limitCleared = round.limited != null && round.limited.agentId !== agentId
      if (!byChanged && !limitCleared) return
      round.by = nextBy
      if (limitCleared) round.limited = null
      this.save(task)
    })
  }

  private reconcileHost(): ReconcileRoundHost {
    return {
      bySession: this.bySession,
      clearRoundTracking: (roundId) => {
        this.clearRoundUserTracking(roundId)
        this.pendingDispatch.delete(roundId)
        this.deliveredDispatch.delete(roundId)
      },
      stick: (round, reason, detail) => this.stick(round, reason, detail),
      now: () => this.now(),
    }
  }

  private settleRemovedStepSession(sessionId: string, kind: 'gone' | 'archived'): void {
    void this.locked(() => {
      const found = this.roundOfSession(sessionId)
      if (!found) {
        this.bySession.delete(sessionId)
        return
      }
      if (
        applyStepSessionRemovedOrArchived(
          this.reconcileHost(),
          found.task,
          found.round,
          sessionId,
          kind,
        )
      ) {
        this.save(found.task)
        this.pump()
      }
    })
  }

  sessionGone(sessionId: string): void {
    this.settleRemovedStepSession(sessionId, 'gone')
  }

  sessionArchived(sessionId: string): void {
    this.settleRemovedStepSession(sessionId, 'archived')
  }

  reconcileAbandonedRounds(): Promise<void> {
    return reconcileAbandonedRoundsInEngine({
      closed: this.closed,
      tasks: this.tasks,
      sessions: this.deps.sessions,
      worktrees: this.deps.worktrees,
      host: this.reconcileHost(),
      locked: (fn) => this.locked(fn),
      roundOf: (taskId, roundId) => this.roundOf(taskId, roundId),
      save: (task) => this.save(task),
      pump: () => this.pump(),
    }).then(() => undefined)
  }

  // 跨主机步骤调度与远端会话事件追踪。

  private remoteTargetsTimeoutMs(): number {
    return this.deps.remote?.targetsTimeoutMs ?? REMOTE_TARGETS_TIMEOUT_MS
  }

  private remoteCallTimeoutMs(): number {
    return this.deps.remote?.callTimeoutMs ?? REMOTE_CALL_TIMEOUT_MS
  }

  private remoteLaunchTimeoutMs(): number {
    return this.deps.remote?.callTimeoutMs ?? REMOTE_LAUNCH_TIMEOUT_MS
  }

  private remotePathsTimeoutMs(): number {
    return this.deps.remote?.callTimeoutMs ?? REMOTE_PATHS_TIMEOUT_MS
  }

  /** Executes a cross-host bridge call with a hard timeout and clean close() cancellation. */
  private callRemote(call: HostBridgeCall, timeoutMs: number): Promise<HostBridgeAnswer> {
    const remote = this.deps.remote
    if (!remote || this.closed) {
      return Promise.resolve({
        ok: false,
        code: 'offline',
        message: 'Cross-host bridge is not available on this host.',
      })
    }
    return new Promise<HostBridgeAnswer>((resolve) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout> | null = null
      const finish = (answer: HostBridgeAnswer): void => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        this.pendingRemoteCalls.delete(cancel)
        resolve(answer)
      }
      const cancel = (): void => {
        finish({
          ok: false,
          code: 'offline',
          message: `Remote bridge call "${call.kind}" aborted because the task engine closed.`,
        })
      }
      this.pendingRemoteCalls.add(cancel)
      timer = setTimeout(() => {
        finish({
          ok: false,
          code: 'offline',
          message: `Remote bridge call "${call.kind}" timed out after ${timeoutMs} ms.`,
          remoteCode: 'timeout',
        })
      }, timeoutMs)
      timer.unref?.()
      Promise.resolve()
        .then(() => remote.call(call))
        .then(
          (answer) => finish(answer),
          (error: unknown) =>
            finish({
              ok: false,
              code: 'failed',
              message: error instanceof Error ? error.message : String(error),
            }),
        )
    })
  }

  /** Refreshes paired remote target snapshot (deduplicated, bounded by timeout). */
  private async refreshRemoteTargets(force = false): Promise<boolean> {
    const remote = this.deps.remote
    if (!remote || this.closed) return false
    if (
      !force &&
      this.remoteTargetsFetchedAt > 0 &&
      this.now() - this.remoteTargetsFetchedAt < REMOTE_TARGETS_TTL_MS
    ) {
      return true
    }
    if (this.remoteTargetsInFlight) return this.remoteTargetsInFlight
    const task = (async (): Promise<boolean> => {
      try {
        const answer = await this.callRemote(
          { kind: 'list_targets' },
          this.remoteTargetsTimeoutMs(),
        )
        if (this.closed) return false
        if (answer.ok && Array.isArray(answer.data)) {
          this.remoteTargets = answer.data as HostBridgeTarget[]
          this.remoteTargetsFetchedAt = this.now()
          return true
        }
        this.deps.log(
          'warn',
          `Could not refresh remote workflow targets: ${answer.ok ? 'invalid response' : answer.message}`,
        )
        return false
      } catch (error) {
        this.deps.log(
          'warn',
          `Could not refresh remote workflow targets: ${(error as Error).message}`,
        )
        return false
      } finally {
        this.remoteTargetsInFlight = null
      }
    })()
    this.remoteTargetsInFlight = task
    return task
  }

  /** 根据当前活跃或等待中的远端步骤，通知宿主是否需要持续转发远端事件。 */
  private syncRemoteEvents(): void {
    const remote = this.deps.remote
    if (!remote) return
    let needed = false
    if (!this.closed) {
      for (const task of this.tasks.values()) {
        if (task.pendingRemoteStops?.length) {
          needed = true
          break
        }
        if (task.status !== 'running') continue
        if (task.rounds.some((r) => Boolean(r.hostId) && LIVE.has(r.state))) {
          needed = true
          break
        }
        if (
          task.waiting.some((w) => {
            if (
              w.blocked?.kind === 'host_offline' ||
              w.blocked?.kind === 'host_unknown' ||
              w.blocked?.kind === 'project_unknown'
            ) {
              return true
            }
            const step = stepOf(task.workflow, w.stepId)
            return step ? this.isRemoteStep(task, step) : false
          })
        ) {
          needed = true
          break
        }
      }
    }
    if (needed === this.remoteEventsNeeded) return
    this.remoteEventsNeeded = needed
    remote.onEventsNeeded?.(needed)
  }

  /** 接收跨机桥推送的主机上下线与远端会话状态事件。 */
  onRemoteEvent(event: HostBridgeEvent): void {
    if (this.closed) return
    if (event.kind === 'host_online') {
      const existing = this.remoteTargets.find((t) => t.hostId === event.hostId)
      if (existing) {
        existing.online = true
        existing.name = event.hostName
      }
      const toReconcile: { taskId: string; roundId: string }[] = []
      for (const task of this.tasks.values()) {
        if (task.status !== 'running' || task.circuitBreaker?.tripped) continue
        for (const round of task.rounds) {
          if (round.pausedByCircuitBreaker) continue
          if (
            round.hostId === event.hostId &&
            !round.heldByUser &&
            (round.state === 'working' ||
              (round.state === 'stuck' && this.interruptedRemoteOnBoot.has(round.id))) &&
            round.sessionId !== null
          ) {
            toReconcile.push({ taskId: task.id, roundId: round.id })
          }
        }
      }
      void this.refreshRemoteTargets(true).then(() => {
        if (this.closed) return
        this.recheck()
        for (const item of toReconcile) {
          void this.reconcileRemoteRound(item.taskId, item.roundId)
        }
        void this.remoteStops.flush(event.hostId)
      })
      return
    }
    if (event.kind === 'host_offline') {
      const existing = this.remoteTargets.find((t) => t.hostId === event.hostId)
      if (existing) existing.online = false
      return
    }
    if (event.kind === 'session_removed') {
      const key = remoteSessionKey(event.hostId, event.sessionId)
      void this.locked(() => {
        this.remoteStops.clearAcrossTasks(event.hostId, event.sessionId)
        const found = this.roundOfRemoteSession(event.hostId, event.sessionId)
        this.byRemoteSession.delete(key)
        if (!found) return
        const { task, round } = found
        this.interruptedRemoteOnBoot.delete(round.id)
        this.remoteRuntime.delete(round.id)
        round.asking = false
        if (task.status === 'running' && LIVE.has(round.state) && round.state !== 'reviewing') {
          this.stick(round, 'session_gone', null)
        }
        for (const r of task.rounds) {
          if (r.hostId === event.hostId && r.sessionId === event.sessionId) r.sessionId = null
        }
        this.save(task)
        this.syncRemoteEvents()
        this.pump()
      })
      return
    }
    if (event.kind === 'session_update') {
      void this.locked(() => {
        const found = this.roundOfRemoteSession(event.hostId, event.summary.id)
        if (!found) return
        const { task, round } = found
        if (task.status !== 'running') return
        if (task.circuitBreaker?.tripped || round.pausedByCircuitBreaker) return
        const summary = event.summary
        const resumingInterrupted =
          round.state === 'stuck' && this.interruptedRemoteOnBoot.has(round.id)
        const userWokeStuck = !resumingInterrupted && canUserWakeStuckRemoteRound(round, summary)
        if (
          round.state !== 'working' &&
          round.state !== 'starting' &&
          !resumingInterrupted &&
          !userWokeStuck
        ) {
          return
        }
        if (resumingInterrupted || userWokeStuck) {
          this.interruptedRemoteOnBoot.delete(round.id)
          resumeStuckRoundState(round, 'working', this.now())
          round.limited = null
          round.reminded = false
          this.save(task)
        }
        if (summary.archivedAt != null && LIVE.has(round.state) && round.state !== 'reviewing') {
          this.interruptedRemoteOnBoot.delete(round.id)
          this.byRemoteSession.delete(remoteSessionKey(event.hostId, summary.id))
          this.remoteRuntime.delete(round.id)
          this.stick(round, 'session_gone', 'Step session was archived.')
          this.save(task)
          this.syncRemoteEvents()
          this.pump()
          return
        }
        const asking = summary.permissionCount > 0 || summary.status === 'awaiting_permission'
        if (round.asking !== asking) {
          round.asking = asking
          this.save(task)
        }
        const rt = this.remoteRuntime.get(round.id) ?? {
          sawActive: false,
          baseLastTurnAt: null,
          inspecting: false,
        }
        this.remoteRuntime.set(round.id, rt)
        const active = ACTIVE_DISPATCH_STATUSES.has(summary.status)
        if (active) {
          rt.sawActive = true
          const answered = !stillAsks(round, summary) && takeAnswer(round)
          const turned = noteRemoteTurn(round, summary)
          if (answered || round.awaitingUser || turned) {
            delete round.awaitingUser
            this.save(task)
          }
          return
        }
        if (round.state !== 'working' || asking || rt.inspecting) return
        const lastTurnAt = summary.lastTurn?.endedAt ?? null
        const turnAdvanced = lastTurnAt !== null && lastTurnAt !== rt.baseLastTurnAt
        if (!rt.sawActive && !turnAdvanced) return
        rt.inspecting = true
        void this.inspectAndSettleRemoteRound(task.id, round.id)
      })
    }
  }

  private roundOfRemoteSession(
    hostId: string,
    sessionId: string,
  ): { task: TaskRecord; round: RoundRecord } | null {
    const ref = this.byRemoteSession.get(remoteSessionKey(hostId, sessionId))
    if (!ref) return null
    const found = this.roundOf(ref.taskId, ref.roundId)
    if (!found) return null
    const latest = found.task.rounds.findLast(
      (r) => r.hostId === hostId && r.sessionId === sessionId,
    )
    return latest ? { task: found.task, round: latest } : found
  }

  /** Starts or reuses a remote step session while validating launch state under `this.locked()`. */
  private async launchRemote(taskId: string, roundId: string): Promise<void> {
    const remote = this.deps.remote
    const initial = await this.locked(() => {
      const found = this.roundOf(taskId, roundId)
      if (!found) return null
      const { task, round } = found
      if (!this.isStartingRound(taskId, roundId, task, round)) {
        this.pauseStartingRoundOnBreaker(task, round)
        return null
      }
      if (!remote) {
        this.stick(round, 'start_failed', 'Cross-host bridge is not available on this host.')
        this.save(task)
        this.syncRemoteEvents()
        this.pump()
        return null
      }
      const hostId = round.hostId!
      const hostName = round.hostName ?? hostId
      const coordinatorName = remote.selfHostName() || remote.selfHostId() || 'Kettu'
      round.startedAt = this.now()
      return {
        task,
        round,
        hostId,
        hostName,
        coordinatorName,
        where: {
          hostName,
          coordinatorName,
          folder: round.projectPath ?? null,
        },
        // Set when an earlier try of this start got no answer.
        again: round.launch ?? null,
        sessionId: round.launch ? round.launch.sessionId : round.sessionId,
      }
    })
    if (!initial || !remote) return
    const { task, round, hostId, hostName, coordinatorName, where } = initial
    let again = initial.again

    try {
      const remoteResolveAttachment = await this.resolveRemotePromptAttachments(
        taskId,
        roundId,
        task,
        round,
        coordinatorName,
      )
      const remotePromptOptions = remoteResolveAttachment
        ? { resolveAttachment: remoteResolveAttachment }
        : undefined
      let sessionId = initial.sessionId
      let baseLastTurnAt: number | null = null
      let sawActive = false
      let reused = false
      let reusedMissingTools: string[] | undefined
      // A repeated prompt's session, whose turn may be over by now.
      let resumed: RemoteSessionSummary | null = null

      if (sessionId) {
        const inspect = await this.callRemote(
          {
            kind: 'inspect_session',
            hostId,
            sessionId,
          },
          this.remoteCallTimeoutMs(),
        )
        if (inspect.ok && inspect.data) {
          const data = inspect.data as RemoteSessionInspect
          baseLastTurnAt = data.summary.lastTurn?.endedAt ?? null
          reusedMissingTools = data.summary.missingBotTools
          // Another round of the session: what changed before it is not this one's.
          const record =
            !round.pathsRecorded &&
            Boolean(stepOf(task.workflow, round.stepId)?.allowedPaths?.length)
          if (record) {
            const recorded = await this.callRemote(
              { kind: 'record_step_paths', hostId, sessionId },
              this.remotePathsTimeoutMs(),
            )
            if (!recorded.ok && recorded.code === 'offline') {
              await this.requeueOfflineRemoteRound(task, round, hostName, hostId)
              return
            }
            if (!recorded.ok && recorded.code !== 'not_found') throw new Error(recorded.message)
          }
          const sendPayload = await this.locked(() => {
            if (!this.isStartingRound(taskId, roundId, task, round)) {
              this.pauseStartingRoundOnBreaker(task, round)
              return null
            }
            if (record) {
              // Kept before the prompt goes, so a restart does not record over the step's changes.
              round.pathsRecorded = true
            }
            if (again) baseLastTurnAt = again.baseLastTurnAt
            const { asked, requestId } = beginLaunch(round, again, sessionId, baseLastTurnAt)
            if (sessionId) this.remoteStops.clear(task, hostId, sessionId)
            noteRemoteTurn(round, data.summary, { resetTurn: true })
            recordRemoteUserTurnHandled(round, data.summary)
            this.save(task)
            const own = !task.rounds.some(
              (r) => r !== round && r.hostId === hostId && r.sessionId === sessionId,
            )
            return {
              text: own
                ? remoteStepPrompt(task, asked, where, remotePromptOptions)
                : remoteAgainPrompt(task, asked, where, remotePromptOptions),
              from: this.remoteStepFrom(task),
              requestId,
            }
          })
          if (!sendPayload) return
          await this.pendingSaves.get(task.id)
          const sendAns = await this.callRemote(
            {
              kind: 'send_session',
              hostId,
              sessionId,
              text: sendPayload.text,
              from: sendPayload.from,
              requestId: sendPayload.requestId,
            },
            this.remoteLaunchTimeoutMs(),
          )
          if (!sendAns.ok) {
            if (!launchUnanswered(sendAns, again !== null)) delete round.launch
            if (sendAns.code === 'offline') {
              await this.requeueOfflineRemoteRound(task, round, hostName, hostId)
              return
            }
            if (sendAns.code !== 'not_found') {
              throw new Error(sendAns.message)
            }
            sessionId = null
            again = null
          } else {
            reused = true
            if (again) resumed = await this.remoteSummary(hostId, sessionId)
          }
        } else if (!inspect.ok && inspect.code === 'offline') {
          await this.requeueOfflineRemoteRound(task, round, hostName, hostId)
          return
        } else {
          sessionId = null
          again = null
          delete round.launch
        }
      }

      let createdSummary: SessionSummary | null = null
      if (!reused) {
        const agentIdForCatalog = await this.locked(() => {
          if (!this.isStartingRound(taskId, roundId, task, round)) {
            this.pauseStartingRoundOnBreaker(task, round)
            return null
          }
          return round.by!.agentId
        })
        if (!agentIdForCatalog) return

        let catalog: RemoteAgentCatalog | null = null
        const catalogAns = await this.callRemote(
          {
            kind: 'list_agents',
            hostId,
            agentId: agentIdForCatalog,
          },
          this.remoteTargetsTimeoutMs(),
        )
        if (catalogAns.ok && catalogAns.data) {
          catalog = catalogAns.data as RemoteAgentCatalog
        }
        const createParams = await this.locked(async () => {
          if (!this.isStartingRound(taskId, roundId, task, round)) {
            this.pauseStartingRoundOnBreaker(task, round)
            return null
          }
          const step = stepOf(task.workflow, round.stepId)!
          const { asked } = beginLaunch(round, again, null, null)
          this.save(task)
          const permission = await this.stepPermissionOf(
            task,
            round.stepId,
            round.by!.agentId,
            false,
          )
          return buildRemoteCreateParams({
            step,
            pick: round.by!,
            projectPath: round.projectPath ?? null,
            permission,
            catalog,
            promptText: remoteStepPrompt(task, asked, where, remotePromptOptions),
            title: this.stepFallbackTitle(task, round) ?? `${task.title} · ${step.name}`,
            selfHostId: remote.selfHostId(),
            coordinatorName,
            originSessionId: task.from?.sessionId ?? task.id,
            ...(task.outside ? { from: this.remoteStepFrom(task) } : {}),
          })
        })
        if (!createParams) return
        await this.pendingSaves.get(task.id)

        const createAns = await this.callRemote(
          {
            kind: 'create_session',
            hostId,
            params: createParams,
            requestId: round.launch!.requestId,
          },
          this.remoteLaunchTimeoutMs() +
            (createParams.allowedPaths ? this.remotePathsTimeoutMs() : 0),
        )
        if (!createAns.ok) {
          if (!launchUnanswered(createAns, again !== null)) delete round.launch
          if (createAns.code === 'offline') {
            await this.requeueOfflineRemoteRound(task, round, hostName, hostId)
            return
          }
          throw new Error(createAns.message)
        }
        createdSummary = createAns.data as SessionSummary
        sessionId = createdSummary.id
        sawActive = ACTIVE_DISPATCH_STATUSES.has(createdSummary.status)
        baseLastTurnAt = sawActive ? (createdSummary.lastTurn?.endedAt ?? null) : null
      }

      let inspectImmediately = false
      await this.locked(() => {
        delete round.launch
        const taskPresent = this.tasks.get(taskId) === task
        const active = this.isStartingRound(taskId, roundId, task, round)
        if (!active) {
          if (sessionId) {
            if (taskPresent && round.state === 'stopped' && round.sessionId === null) {
              round.sessionId = sessionId
              if (createdSummary) noteRemoteTurn(round, createdSummary)
              this.save(task)
            }
            void this.remoteStops.stopNow(task, round, hostId, sessionId)
          }
          if (
            taskPresent &&
            !this.closed &&
            task.status === 'running' &&
            task.circuitBreaker?.tripped &&
            round.state === 'starting'
          ) {
            round.sessionId = sessionId
            if (sessionId) {
              this.byRemoteSession.set(remoteSessionKey(hostId, sessionId), {
                taskId: task.id,
                roundId: round.id,
              })
            }
            round.state = 'working'
            round.pausedByCircuitBreaker = true
            this.save(task)
          }
          return
        }
        round.sessionId = sessionId
        const missingTools = createdSummary?.missingBotTools ?? reusedMissingTools
        if (missingTools?.length) round.missingTools = [...missingTools]
        else delete round.missingTools
        if (createdSummary?.projectPath) {
          round.projectPath = createdSummary.projectPath
        }
        noteRemoteTurn(round, createdSummary ?? resumed)
        recordRemoteUserTurnHandled(round, createdSummary ?? resumed)
        this.byRemoteSession.set(remoteSessionKey(hostId, sessionId!), {
          taskId: task.id,
          roundId: round.id,
        })
        const rt: RemoteRoundRuntime = {
          sawActive,
          baseLastTurnAt,
          inspecting: false,
        }
        this.remoteRuntime.set(round.id, rt)
        round.state = 'working'
        round.startedAt ??= this.now()
        this.save(task)
        this.stepEvent(task, round, 'started')
        this.syncRemoteEvents()

        const now = createdSummary ?? resumed
        if (again && round.retryNote && round.retryNote !== again.note) {
          // Written after the prompt that may be there already, which does not have it.
          const sendToken = this.resetRemoteRuntimeForSend(
            round.id,
            now?.lastTurn?.endedAt ?? baseLastTurnAt,
          )
          const note = round.retryNote
          void this.deliverRemoteRoundMessage(taskId, roundId, hostId, sessionId!, note, {
            sendToken,
          })
          return
        }
        // Nothing more is heard of a repeated start whose turn is over, or waits for an answer.
        const missed = again
          ? startMissed(now, createdSummary !== null, baseLastTurnAt)
          : createdSummary && !sawActive && createdSummary.status !== 'awaiting_permission'
        if (missed) {
          rt.inspecting = true
          inspectImmediately = true
        }
      })
      if (inspectImmediately) {
        void this.inspectAndSettleRemoteRound(task.id, round.id)
      }
    } catch (error) {
      await this.locked(() => {
        if (!this.isStartingRound(taskId, roundId, task, round)) {
          this.pauseStartingRoundOnBreaker(task, round)
          return
        }
        this.stick(round, 'start_failed', (error as Error).message)
        this.save(task)
        this.syncRemoteEvents()
        this.pump()
      })
    }
  }

  private async remoteSummary(
    hostId: string,
    sessionId: string,
  ): Promise<RemoteSessionSummary | null> {
    const answer = await this.callRemote(
      { kind: 'inspect_session', hostId, sessionId },
      this.remoteCallTimeoutMs(),
    )
    return answer.ok ? ((answer.data as RemoteSessionInspect | null)?.summary ?? null) : null
  }

  /** Requeues a remote round when its target host is offline at launch time. */
  private async requeueOfflineRemoteRound(
    task: TaskRecord,
    round: RoundRecord,
    hostName: string,
    hostId: string,
  ): Promise<void> {
    await this.locked(() => {
      if (!this.isStartingRound(task.id, round.id, task, round)) {
        this.pauseStartingRoundOnBreaker(task, round)
        return
      }
      round.startedAt = null
      round.state = 'stopped'
      round.endedAt = this.now()
      const existing = this.remoteTargets.find((t) => t.hostId === hostId)
      if (existing) existing.online = false
      const already = task.waiting.find((w) => w.stepId === round.stepId)
      const blocked: BlockedReason = { kind: 'host_offline', host: hostName, hostId }
      const { launch } = round
      delete round.launch
      if (already) {
        already.blocked = blocked
        if (launch) already.launch = launch
      } else {
        task.waiting.push({
          stepId: round.stepId,
          since: this.now(),
          arrivals: [round.lane],
          sentBack: round.sentBack,
          retryNote: round.retryNote,
          ...(round.userInput ? { userInput: structuredClone(round.userInput) } : {}),
          blocked,
          ...(launch ? { launch } : {}),
          picker: null,
        })
      }
      this.save(task)
      this.syncRemoteEvents()
      this.pump()
    })
  }

  /** Reconciles a remote round after restart or host reconnect. */
  private async reconcileRemoteRound(
    taskId: string,
    roundId: string,
    options?: { onStartup?: boolean },
  ): Promise<void> {
    const remote = this.deps.remote
    if (!remote || this.closed) return
    const snapshot = await this.locked(() => {
      const found = this.roundOf(taskId, roundId)
      const canReconcile =
        found &&
        found.task.status === 'running' &&
        (found.round.state === 'working' ||
          (found.round.state === 'stuck' && this.interruptedRemoteOnBoot.has(roundId))) &&
        Boolean(found.round.hostId) &&
        Boolean(found.round.sessionId)
      if (!canReconcile || !found) {
        return null
      }
      const rt = this.remoteRuntime.get(roundId) ?? {
        sawActive: true,
        baseLastTurnAt: null,
        inspecting: false,
      }
      if (rt.inspecting) {
        rt.again = true
        return null
      }
      rt.inspecting = true
      this.remoteRuntime.set(roundId, rt)
      return { hostId: found.round.hostId!, sessionId: found.round.sessionId! }
    })
    if (!snapshot) return
    await this.inspectAndSettleRemoteRound(taskId, roundId, options)
  }

  /** Inspects a remote session's latest reply and advances or settles the step. */
  private async inspectAndSettleRemoteRound(
    taskId: string,
    roundId: string,
    options?: { onStartup?: boolean },
  ): Promise<void> {
    const remote = this.deps.remote
    if (!remote || this.closed) return
    const ref = await this.locked(() => {
      const found = this.roundOf(taskId, roundId)
      const canReconcile =
        found &&
        found.task.status === 'running' &&
        (found.round.state === 'working' ||
          (found.round.state === 'stuck' && this.interruptedRemoteOnBoot.has(roundId))) &&
        Boolean(found.round.hostId) &&
        Boolean(found.round.sessionId)
      if (!canReconcile || !found) {
        return null
      }
      return {
        hostId: found.round.hostId!,
        sessionId: found.round.sessionId!,
        projectPath: found.task.projectPath,
        step: stepOf(found.task.workflow, found.round.stepId)!,
        task: found.task,
        round: found.round,
      }
    })
    if (!ref) return

    const answer = await this.callRemote(
      {
        kind: 'inspect_session',
        hostId: ref.hostId,
        sessionId: ref.sessionId,
      },
      this.remoteCallTimeoutMs(),
    )
    if (this.closed) return

    if (!answer.ok) {
      await this.locked(() => {
        const rt = this.remoteRuntime.get(roundId)
        if (rt) rt.inspecting = false
        const found = this.roundOf(taskId, roundId)
        if (!found || found.task.status !== 'running') return
        const { task, round } = found
        const canSettle =
          round.state === 'working' ||
          (round.state === 'stuck' && this.interruptedRemoteOnBoot.has(round.id))
        if (!canSettle) return
        if (answer.code === 'not_found') {
          this.interruptedRemoteOnBoot.delete(round.id)
          this.byRemoteSession.delete(remoteSessionKey(ref.hostId, ref.sessionId))
          this.remoteRuntime.delete(roundId)
          round.sessionId = null
          this.stick(round, 'session_gone', null)
          this.save(task)
          this.syncRemoteEvents()
          this.pump()
        } else if (options?.onStartup && round.state === 'working' && !round.question) {
          // Stale remote step could not be verified on boot; surface as stuck for recovery while
          // keeping sessionId so a later host_online event can still reconcile it automatically.
          const hostLabel = round.hostName ?? ref.hostId
          this.stick(
            round,
            'start_failed',
            `Interrupted by restart; host "${hostLabel}" was unreachable (${answer.message}).`,
          )
          this.interruptedRemoteOnBoot.add(round.id)
          this.save(task)
          this.syncRemoteEvents()
          this.pump()
        }
      })
      return
    }

    const inspect = answer.data as RemoteSessionInspect
    const summary = inspect.summary
    if (summary.archivedAt != null) {
      await this.locked(() => {
        const found = this.roundOf(taskId, roundId)
        const rt = this.remoteRuntime.get(roundId)
        if (rt) rt.inspecting = false
        if (!found || found.task.status !== 'running') return
        if (LIVE.has(found.round.state) && found.round.state !== 'reviewing') {
          this.interruptedRemoteOnBoot.delete(found.round.id)
          this.byRemoteSession.delete(remoteSessionKey(ref.hostId, ref.sessionId))
          this.remoteRuntime.delete(roundId)
          this.stick(found.round, 'session_gone', 'Step session was archived.')
          this.save(found.task)
          this.syncRemoteEvents()
          this.pump()
        }
      })
      return
    }
    const asking = summary.permissionCount > 0 || summary.status === 'awaiting_permission'
    const active = ACTIVE_DISPATCH_STATUSES.has(summary.status) || asking
    // As for a local step, the question stays open however a turn ends that the user did not write in.
    if (active || stillAsks(ref.round, summary)) {
      await this.locked(() => {
        const found = this.roundOf(taskId, roundId)
        const rt = this.remoteRuntime.get(roundId)
        if (rt) {
          rt.inspecting = false
          rt.sawActive = active
          if (!active) rt.baseLastTurnAt = summary.lastTurn?.endedAt ?? rt.baseLastTurnAt
        }
        if (!found || found.task.status !== 'running') return
        let changed = false
        if (found.round.state === 'stuck' && this.interruptedRemoteOnBoot.delete(found.round.id)) {
          resumeStuckRoundState(found.round, 'working', this.now())
          changed = true
        }
        if (found.round.asking !== asking) {
          found.round.asking = asking
          changed = true
        }
        if (!asking && !stillAsks(found.round, summary) && takeAnswer(found.round)) changed = true
        if (active && noteRemoteTurn(found.round, summary)) changed = true
        if (changed) {
          this.save(found.task)
          this.syncRemoteEvents()
        }
      })
      return
    }

    const parsed = parseRemoteStepReport(inspect.lastReply ?? '')
    const question = questionIn(inspect.lastReply)
    const outside =
      parsed.ok && !question && summary.lastTurn?.reason !== 'cancelled'
        ? await this.remoteOutsideFiles(ref.task, ref.round)
        : null
    if (this.closed) return
    if (outside?.offline) {
      // The report waits for the computer to come back, as when its session cannot be read.
      const again = await this.locked(() => {
        const rt = this.remoteRuntime.get(roundId)
        if (!rt) return false
        const cameBack = rt.again === true
        rt.inspecting = false
        delete rt.again
        return cameBack
      })
      if (again) void this.reconcileRemoteRound(taskId, roundId)
      return
    }
    let prebuiltDocument: RoundRecord['document'] = null
    let documentError: string | null = null
    if (parsed.ok && ref.step.handIn === 'document' && parsed.document) {
      if (this.deps.documents.createFromRemote) {
        try {
          prebuiltDocument = await this.deps.documents.createFromRemote({
            projectPath: ref.projectPath,
            sessionId: ref.sessionId,
            title: parsed.document.title,
            content: parsed.document.content,
            note: parsed.note ?? undefined,
          })
        } catch (error) {
          documentError = `Could not save remote document artifact: ${(error as Error).message}`
        }
      } else {
        documentError = 'This host cannot store a remote document artifact.'
      }
    }

    const reminderToSend = await this.locked(
      async (): Promise<{ text: string; sendToken: number } | null> => {
        const found = this.roundOf(taskId, roundId)
        const rt = this.remoteRuntime.get(roundId)
        if (rt) rt.inspecting = false
        if (!found || found.task.status !== 'running') return null
        if (found.task.circuitBreaker?.tripped || found.round.pausedByCircuitBreaker) return null
        const resumingInterrupted =
          found.round.state === 'stuck' && this.interruptedRemoteOnBoot.has(found.round.id)
        if (found.round.state !== 'working' && !resumingInterrupted) return null
        const { task, round } = found
        if (resumingInterrupted) {
          this.interruptedRemoteOnBoot.delete(round.id)
          resumeStuckRoundState(round, 'working', this.now())
        }
        const step = stepOf(task.workflow, round.stepId)!

        if (round.asking) round.asking = false

        const remoteInteractive = isInteractiveStep(task, round.stepId)
        const heldOutcome = evaluateRemoteInspectHold(
          {
            holdByUser: (r, kind) => this.holdByUser(r, kind),
            stick: (r, reason, detail) => this.stick(r, reason, detail),
          },
          {
            task,
            round,
            inspect,
            parsedOk: parsed.ok,
            documentError,
            question,
            remoteInteractive,
          },
        )
        if (heldOutcome === 'held') {
          if (rt) {
            rt.sawActive = false
            rt.baseLastTurnAt = summary.lastTurn?.endedAt ?? rt.baseLastTurnAt
          }
          this.save(task)
          this.syncRemoteEvents()
          this.pump()
          return null
        }
        if (heldOutcome === 'stuck') {
          this.save(task)
          this.syncRemoteEvents()
          this.pump()
          return null
        }

        if (question) {
          delete round.heldByUser
          round.question = question
          round.askedAt = summary.lastTurn?.endedAt
          if (rt) {
            rt.sawActive = false
            rt.baseLastTurnAt = summary.lastTurn?.endedAt ?? rt.baseLastTurnAt
          }
          this.save(task)
          this.pump()
          return null
        }

        if (remoteInteractive && !parsed.ok && parsed.reason === 'missing') {
          // 远端交互式步骤正常结束回复且未附汇报块：保持存活等待用户多轮对话，不催促也不标 stuck。
          delete round.heldByUser
          round.awaitingUser = true
          round.reminded = false
          if (rt) {
            rt.sawActive = false
            rt.baseLastTurnAt = summary.lastTurn?.endedAt ?? rt.baseLastTurnAt
          }
          this.save(task)
          this.pump()
          return null
        }

        if (!parsed.ok || documentError) {
          const failureText = documentError ?? (parsed.ok ? '' : parsed.detail)
          if (!round.reminded) {
            round.reminded = true
            const sendToken = this.resetRemoteRuntimeForSend(
              round.id,
              summary.lastTurn?.endedAt ?? rt?.baseLastTurnAt ?? null,
            )
            this.save(task)
            return {
              text: remoteReminderPrompt(step, failureText ? [failureText] : []),
              sendToken,
            }
          } else {
            this.stick(round, 'no_report', failureText || null)
            this.save(task)
            this.syncRemoteEvents()
            this.pump()
          }
          return null
        }

        const reportResult = await this.applyReport(
          task,
          round,
          ref.sessionId,
          {
            outcome: parsed.outcome,
            note: parsed.note,
            artifactId: prebuiltDocument?.artifactId ?? null,
            deliverables: parsed.deliverables,
          },
          { remote: true, prebuiltDocument, ...(outside ? { prechecked: { outside } } : {}) },
        )
        if (reportResult.next.kind === 'stuck') {
          this.remoteRuntime.delete(round.id)
          this.syncRemoteEvents()
        } else if (!reportResult.accepted) {
          if (round.heldByUser !== undefined) {
            if (rt) {
              rt.sawActive = false
              rt.baseLastTurnAt = summary.lastTurn?.endedAt ?? rt.baseLastTurnAt
            }
            this.save(task)
            this.syncRemoteEvents()
            this.pump()
            return null
          }
          const failures = reportResult.checks.filter((c) => !c.ok).map((c) => c.detail ?? c.check)
          if (!round.reminded) {
            round.reminded = true
            const sendToken = this.resetRemoteRuntimeForSend(
              round.id,
              summary.lastTurn?.endedAt ?? rt?.baseLastTurnAt ?? null,
            )
            this.save(task)
            return {
              text: remoteReminderPrompt(step, failures),
              sendToken,
            }
          } else {
            this.stick(round, 'no_report', failures.join('; ') || null)
            this.save(task)
            this.syncRemoteEvents()
            this.pump()
          }
        } else {
          this.remoteRuntime.delete(round.id)
          this.syncRemoteEvents()
        }
        return null
      },
    )

    if (reminderToSend) {
      await this.deliverRemoteRoundMessage(
        taskId,
        roundId,
        ref.hostId,
        ref.sessionId,
        reminderToSend.text,
        { sendToken: reminderToSend.sendToken },
      )
    }
  }

  private resetRemoteRuntimeForSend(roundId: string, baseLastTurnAt?: number | null): number {
    const prev = this.remoteRuntime.get(roundId)
    const sendToken = ++this.nextRemoteSendToken
    for (const task of this.tasks.values()) {
      const round = task.rounds.find((r) => r.id === roundId)
      if (round) {
        resetRemoteTurnForSend(round)
        break
      }
    }
    this.remoteRuntime.set(roundId, {
      sawActive: false,
      baseLastTurnAt:
        baseLastTurnAt !== undefined ? baseLastTurnAt : (prev?.baseLastTurnAt ?? null),
      inspecting: false,
      sendToken,
    })
    return sendToken
  }

  /** The task as the sender of what its steps on a paired computer are sent. */
  private remoteStepFrom(task: TaskRecord): FromSession {
    const hostId = this.deps.remote?.selfHostId() ?? ''
    return {
      sessionId: task.from?.sessionId ?? task.id,
      title: task.title,
      hostId,
      hostName: this.deps.remote?.selfHostName() || hostId || 'Kettu',
      report: false,
      ...(task.outside ? { outside: true as const } : {}),
    }
  }

  private async sendRemoteMessage(
    hostId: string,
    sessionId: string,
    text: string,
  ): Promise<HostBridgeAnswer> {
    if (this.closed) {
      return {
        ok: false,
        code: 'offline',
        message: 'Task engine is closed.',
      }
    }
    const ref = this.byRemoteSession.get(remoteSessionKey(hostId, sessionId))
    const task = ref && this.tasks.get(ref.taskId)
    const from = task?.outside ? { from: this.remoteStepFrom(task) } : {}
    const answer = await this.callRemote(
      { kind: 'send_session', hostId, sessionId, text, ...from },
      this.remoteCallTimeoutMs(),
    )
    if (!answer.ok && !this.closed) {
      this.deps.log('warn', `Could not message remote step session ${sessionId}: ${answer.message}`)
    }
    return answer
  }

  private async deliverRemoteRoundMessage(
    taskId: string,
    roundId: string,
    hostId: string,
    sessionId: string,
    text: string,
    options?: { sendToken?: number; onlyOnNotFound?: boolean },
  ): Promise<HostBridgeAnswer> {
    const answer = await this.sendRemoteMessage(hostId, sessionId, text)
    if (this.closed || answer.ok) return answer
    if (options?.onlyOnNotFound && answer.code !== 'not_found') return answer
    await this.locked(() => {
      if (this.closed) return
      const found = this.roundOf(taskId, roundId)
      if (!found || found.task.status !== 'running') return
      const { task, round } = found
      if (task.circuitBreaker?.tripped || round.pausedByCircuitBreaker) return
      if (round.state !== 'working' && round.state !== 'picking') return
      if (round.hostId !== hostId || round.sessionId !== sessionId) return
      if (answer.code === 'not_found') {
        this.interruptedRemoteOnBoot.delete(round.id)
        this.byRemoteSession.delete(remoteSessionKey(hostId, sessionId))
        round.sessionId = null
        this.stick(round, 'session_gone', null)
      } else {
        const rt = this.remoteRuntime.get(round.id)
        if (options?.sendToken !== undefined && rt?.sendToken !== options.sendToken) return
        // An RPC timeout can lose the ack after the remote session already began executing.
        if (answer.code === 'offline' && rt && ((rt.sawActive && !round.asking) || rt.inspecting)) {
          return
        }
        this.interruptedRemoteOnBoot.delete(round.id)
        const reason: StuckReason =
          answer.code === 'offline' && this.deps.remote
            ? round.picks
              ? 'no_pick'
              : 'no_report'
            : 'start_failed'
        const hostLabel = round.hostName ?? hostId
        const detail =
          answer.code === 'offline' && this.deps.remote
            ? `Could not reach remote host "${hostLabel}" (${answer.message}).`
            : answer.message || `Could not message remote step session on "${hostLabel}".`
        this.stick(round, reason, detail)
      }
      this.save(task)
      this.syncRemoteEvents()
      this.pump()
    })
    return answer
  }

  // The step's tools.

  /** 检查当前轮次是否仍开放上报；若已关闭或等待挑人则直接给出拒绝响应（供无锁预检与锁内复核复用）。 */
  private closedReportResult(task: TaskRecord, round: RoundRecord): ReportResult | null {
    if (task.circuitBreaker?.tripped || round.pausedByCircuitBreaker) {
      return {
        accepted: false,
        checks: [
          {
            check: 'step_open',
            ok: false,
            detail:
              'This workflow task is paused by its global circuit breaker and waiting for the user to extend or stop it. Stop and do not call report_step again until resumed.',
          },
        ],
        next: { kind: 'stop' },
        facts: null,
      }
    }
    const waitingPick =
      task.status === 'running' &&
      ((round.state === 'picking' && round.picks !== null) || isPickStuck(round))
    const openForReport =
      task.status === 'running' &&
      (round.state === 'working' || round.state === 'starting' || isReportStuck(round))
    if (openForReport) return null
    const pendingPickSteps = waitingPick
      ? round.picks!.needed.filter((s) => !round.picks!.made.includes(s))
      : []
    return {
      accepted: false,
      checks: [
        {
          check: 'step_open',
          ok: false,
          detail: waitingPick
            ? `Your report was accepted already; call pick_step_agents for ${pendingPickSteps.join(', ')}.`
            : `This step is not open for a report (task status: ${task.status}, round state: ${round.state}). Stop and do not call report_step again.`,
        },
      ],
      next: waitingPick ? { kind: 'pick', steps: pendingPickSteps } : { kind: 'stop' },
      facts: null,
    }
  }

  /** 并发检查交付物中的本地文件是否存在（纯只读 I/O，严禁在全局锁内调用）。 */
  private async checkDeliverablesReadOnly(
    baseFolder: string,
    items: readonly StepDeliverable[],
  ): Promise<PrecheckedDeliverable[]> {
    return await Promise.all(
      items.map(async (item): Promise<PrecheckedDeliverable> => {
        if (item.kind !== 'file') return { item, path: null, exists: true }
        const file = path.resolve(baseFolder, item.path)
        const exists = await this.exists(file)
        return { item, path: file, exists }
      }),
    )
  }

  /**
   * 步骤会话上报入口：
   * 1. 无锁轻量快照与开放态快速路径（已关闭步骤立即返回 stop/pick，不等待全局锁）；
   * 2. 在全局锁外带服务端 deadline 与 AbortSignal 执行文档元数据、版本及交付文件只读校验；
   * 3. 排队获取锁（支持提前取消且跳过迟到提交）后仅做轻量状态复核与原子提交。
   */
  async report(
    sessionId: string,
    input: ReportInput,
    options?: ReportOptions,
  ): Promise<ReportResult> {
    if (input.question) return this.ask(sessionId, input.question)
    const totalStart = Date.now()
    const deadline = createReportDeadline(options)
    const cancelOnClose = () => deadline.abortByClose()
    this.activeReports.add(cancelOnClose)

    const fileCount = input.deliverables?.filter((item) => item.kind === 'file').length ?? 0
    const linkCount = input.deliverables?.filter((item) => item.kind === 'link').length ?? 0
    const metrics: ReportMetrics = {
      docVerifyMs: 0,
      filesVerifyMs: 0,
      gitVerifyMs: 0,
      lockWaitMs: 0,
      commitMs: 0,
      attempts: 0,
    }
    let lastTaskId = 'unknown'
    let lastRoundId = 'unknown'
    let lastStepId = 'unknown'

    // 脱敏收包诊断日志：仅记录 ID 与计数，绝不记录正文、note 或文件路径。
    this.deps.log(
      'info',
      `workflow.report received session=${sessionId} hasArtifact=${input.artifactId !== null} files=${fileCount} links=${linkCount} timeoutMs=${deadline.timeoutMs}`,
    )

    try {
      for (let attempt = 0; attempt < MAX_REPORT_VERIFY_ATTEMPTS; attempt++) {
        metrics.attempts = attempt + 1
        deadline.throwIfAborted('preflight')

        // 阶段 1：无锁快照检查——非步骤会话直接报错，已关闭/待挑人轮次零等待快速返回。
        const snapshot = this.roundOfSession(sessionId)
        if (!snapshot) {
          throw new HostError('restricted', 'This session does not work on a workflow step')
        }
        const snapTask = snapshot.task
        const snapRound = snapshot.round
        lastTaskId = snapTask.id
        lastRoundId = snapRound.id
        lastStepId = snapRound.stepId

        const closedFast = this.closedReportResult(snapTask, snapRound)
        if (closedFast) {
          this.deps.log(
            'info',
            `workflow.report closed_fast session=${sessionId} task=${lastTaskId} round=${lastRoundId} step=${lastStepId} next=${closedFast.next.kind} totalMs=${Date.now() - totalStart}`,
          )
          return closedFast
        }

        const snapStep = stepOf(snapTask.workflow, snapRound.stepId)!
        const snapLane = snapTask.lanes.find((l) => l.id === snapRound.lane)
        const snapWorktree = snapLane?.worktree ?? null
        const snapBaseFolder = snapWorktree ? worktreeWorkDir(snapWorktree) : snapTask.projectPath
        const snapSince = snapRound.startedAt ?? snapRound.queuedAt
        const snapOutcome =
          input.outcome === null
            ? snapStep.outcomes.length === 1
              ? snapStep.outcomes[0]!
              : undefined
            : outcomeOf(snapStep, input.outcome)
        const snapSplits = splitsNext(snapTask, snapOutcome)
        const askingBlocks = snapRound.asking && this.pendingForAsking(sessionId, false).blocked

        // 阶段 2：在全局锁之外执行所有只读 I/O 校验（文档元数据/版本、交付文件 stat、只读 git 状态）。
        const prechecked: PrecheckedReport = {}
        if (!askingBlocks) {
          if (snapStep.handIn === 'document' && input.artifactId !== null) {
            deadline.throwIfAborted('verify_document')
            const docStart = Date.now()
            const written = await deadline.race(
              this.deps.documents.written(input.artifactId, sessionId, snapSince),
              'verify_document',
            )
            metrics.docVerifyMs += Date.now() - docStart
            prechecked.document = {
              artifactId: input.artifactId,
              since: snapSince,
              written,
            }
          }

          if (input.deliverables && input.deliverables.length > 0 && fileCount > 0) {
            deadline.throwIfAborted('verify_deliverables')
            const filesStart = Date.now()
            const items = await deadline.race(
              this.checkDeliverablesReadOnly(snapBaseFolder, input.deliverables),
              'verify_deliverables',
            )
            metrics.filesVerifyMs += Date.now() - filesStart
            prechecked.deliverables = { baseFolder: snapBaseFolder, items }
          }

          if (snapWorktree && !snapRound.merge && (snapRound.lane !== MAIN || snapSplits)) {
            deadline.throwIfAborted('verify_deliverables')
            const gitStart = Date.now()
            const checked = await deadline.race(
              worktreeUncommitted(this.deps.git, snapWorktree, deadline.signal),
              'verify_deliverables',
            )
            metrics.gitVerifyMs += Date.now() - gitStart
            prechecked.uncommitted = {
              key: worktreeKey(snapWorktree),
              left: checked.left,
              error: checked.error,
            }
          }

          if (snapRound.pathBase && !snapRound.merge) {
            deadline.throwIfAborted('verify_deliverables')
            const gitStart = Date.now()
            prechecked.outside = await deadline.race(
              this.outsideFiles(snapTask, snapRound, deadline.signal),
              'verify_deliverables',
            )
            metrics.gitVerifyMs += Date.now() - gitStart
          }
        }

        // 阶段 3：带取消/超时感知地进入全局锁，复核轮次一致性并原子提交。
        const { value: commitOutcome, lockWaitMs } = await this.lockedCancellable<
          { kind: 'done'; result: ReportResult } | { kind: 'reverify' }
        >(deadline, async () => {
          const commitStart = Date.now()
          const found = this.roundOfSession(sessionId)
          if (!found) {
            throw new HostError('restricted', 'This session does not work on a workflow step')
          }
          const { task, round } = found
          lastTaskId = task.id
          lastRoundId = round.id
          lastStepId = round.stepId

          const closedNow = this.closedReportResult(task, round)
          if (closedNow) {
            metrics.commitMs += Date.now() - commitStart
            return { kind: 'done', result: closedNow }
          }

          // 复核轮次在锁外校验期间是否发生变化，若只读预检缓存缺失或过期则释放锁重检，严禁锁内等待只读 I/O。
          const step = stepOf(task.workflow, round.stepId)!
          const stillAskingBlocks = round.asking && this.pendingForAsking(sessionId, false).blocked
          if (!stillAskingBlocks) {
            const latestSince = round.startedAt ?? round.queuedAt
            const latestLane = task.lanes.find((l) => l.id === round.lane)
            const latestWorktree = latestLane?.worktree ?? null
            const latestBaseFolder = latestWorktree
              ? worktreeWorkDir(latestWorktree)
              : task.projectPath
            const latestOutcome =
              input.outcome === null
                ? step.outcomes.length === 1
                  ? step.outcomes[0]!
                  : undefined
                : outcomeOf(step, input.outcome)
            const latestSplits = splitsNext(task, latestOutcome)
            const needsDoc = step.handIn === 'document' && input.artifactId !== null
            const docStale =
              needsDoc &&
              (!prechecked.document ||
                prechecked.document.artifactId !== input.artifactId ||
                prechecked.document.since !== latestSince)
            const filesStale =
              fileCount > 0 &&
              (!prechecked.deliverables || prechecked.deliverables.baseFolder !== latestBaseFolder)
            const uncommittedStale =
              latestWorktree !== null &&
              !round.merge &&
              (round.lane !== MAIN || latestSplits) &&
              (!prechecked.uncommitted ||
                prechecked.uncommitted.key !== worktreeKey(latestWorktree))
            if (docStale || filesStale || uncommittedStale) {
              metrics.commitMs += Date.now() - commitStart
              return { kind: 'reverify' }
            }
          }

          const result = await this.applyReport(task, round, sessionId, input, {
            remote: false,
            prechecked,
            deadline,
          })
          metrics.commitMs += Date.now() - commitStart
          return { kind: 'done', result }
        })
        metrics.lockWaitMs += lockWaitMs

        if (commitOutcome.kind === 'reverify') continue

        this.deps.log(
          'info',
          `workflow.report done session=${sessionId} task=${lastTaskId} round=${lastRoundId} step=${lastStepId} accepted=${commitOutcome.result.accepted} next=${commitOutcome.result.next.kind} docVerifyMs=${metrics.docVerifyMs} filesVerifyMs=${metrics.filesVerifyMs} gitVerifyMs=${metrics.gitVerifyMs} lockWaitMs=${metrics.lockWaitMs} commitMs=${metrics.commitMs} totalMs=${Date.now() - totalStart} attempts=${metrics.attempts}`,
        )
        return commitOutcome.result
      }

      // 连续多次并发变动仍未能完成一致预检：返回明确重试错误，不挂起也不在锁内强等只读 I/O。
      throw new ReportAbortError(
        'timeout',
        'commit',
        'report_step could not complete because the step state changed concurrently during verification. Please retry report_step.',
      )
    } catch (error) {
      if (error instanceof ReportAbortError) {
        this.deps.log(
          'warn',
          `workflow.report aborted session=${sessionId} task=${lastTaskId} round=${lastRoundId} step=${lastStepId} code=${error.code} stage=${error.stage} docVerifyMs=${metrics.docVerifyMs} filesVerifyMs=${metrics.filesVerifyMs} gitVerifyMs=${metrics.gitVerifyMs} lockWaitMs=${metrics.lockWaitMs} commitMs=${metrics.commitMs} totalMs=${Date.now() - totalStart} attempts=${metrics.attempts}`,
        )
      }
      throw error
    } finally {
      this.activeReports.delete(cancelOnClose)
      deadline.dispose()
    }
  }

  /** The step waits for the user's answer to `question`, which their reply in its session gives. */
  private ask(sessionId: string, question: string): Promise<ReportResult> {
    return this.locked(() => {
      const found = this.roundOfSession(sessionId)
      if (!found) throw new HostError('restricted', 'This session does not work on a workflow step')
      const { task, round } = found
      const closed = this.closedReportResult(task, round)
      if (closed && closed.next.kind !== 'pick') return closed
      const pending = round.asking ? this.pendingForAsking(sessionId, false) : null
      if (pending?.blocked) {
        const detail = formatAskingRejection(pending.items)
        const checks: ReportResult['checks'] = [{ check: 'answered', ok: false, detail }]
        return { accepted: false, checks, next: { kind: 'retry' }, facts: null }
      }
      this.resumeStuck(round, false)
      this.resumedFromStuck.delete(round.id)
      delete round.heldByUser
      round.question = questionOf(question)!
      round.reminded = false
      this.save(task)
      this.pump()
      return { accepted: true, checks: [], next: { kind: 'user' }, facts: null }
    })
  }

  private pendingForAsking(
    sessionId: string | null,
    remote: boolean,
  ): { blocked: boolean; items: readonly PendingSessionRequest[] } {
    if (remote || sessionId === null) return { blocked: true, items: [] }
    if (this.deps.sessions.pendingRequests !== undefined) {
      const items = this.deps.sessions.pendingRequests(sessionId)
      return { blocked: items.length > 0, items }
    }
    if (this.deps.sessions.hasPending !== undefined) {
      return { blocked: this.deps.sessions.hasPending(sessionId), items: [] }
    }
    return { blocked: true, items: [] }
  }

  /** Unified report validation and advancement shared by MCP `report_step` and structured reports. */
  private async applyReport(
    task: TaskRecord,
    round: RoundRecord,
    sessionId: string,
    input: ReportInput,
    mode: {
      remote: boolean
      structured?: boolean
      prebuiltDocument?: RoundRecord['document']
      prechecked?: PrecheckedReport
      deadline?: ReportDeadline
    },
  ): Promise<ReportResult> {
    const deadline = mode.deadline
    const step = stepOf(task.workflow, round.stepId)!
    const checks: CheckLine<ReportCheck>[] = []
    const line = (check: ReportCheck, ok: boolean, detail: string | null = null) =>
      checks.push({ check, ok, detail: ok ? null : detail })
    const refused = (): ReportResult => ({
      accepted: false,
      checks,
      next: { kind: 'retry' },
      facts: null,
    })
    const closed = this.closedReportResult(task, round)
    if (closed) return closed
    line('step_open', true)
    if (round.question) {
      line('answered', false, formatAskingRejection([], REPORT_TOOL, round.question))
      return refused()
    }
    const checkPaths = async (known?: OutsideFiles): Promise<ReportResult | null> => {
      if (!round.pathBase && !known) return null
      const outside = known ?? (await this.outsideFiles(task, round, deadline?.signal))
      deadline?.throwIfAborted('commit')
      if (outside.error !== null) {
        line(
          'allowed_paths',
          false,
          `Could not check the changed files against allowed_paths (${outside.error}). Resolve the Git error and report again.`,
        )
        return refused()
      }
      if (outside.files.length === 0) return null
      const listed = this.stickOutside(task, round, outside)
      line('allowed_paths', false, `This step changed files outside its allowed_paths: ${listed}.`)
      return { accepted: false, checks, next: { kind: 'stuck' }, facts: null }
    }
    if (round.asking) {
      // Reconcile against live pending requests in memory so already-settled or empty-answer
      // questions never deadlock report_step, and include actionable details when a real one blocks.
      const pending = this.pendingForAsking(round.sessionId, mode.remote)
      if (!pending.blocked) {
        round.asking = false
        this.pausedByQuestion.delete(round.id)
        this.save(task)
      } else {
        line('answered', false, formatAskingRejection(pending.items))
        return refused()
      }
    }
    const outcome =
      input.outcome === null
        ? step.outcomes.length === 1
          ? step.outcomes[0]!
          : undefined
        : outcomeOf(step, input.outcome)
    const names = step.outcomes.map((o) => `"${o.name}"`).join(', ')
    line('outcome', outcome !== undefined, `Report one of this step's outcomes: ${names}.`)
    const back = outcome ? isBackArrow(task.workflow, step.id, outcome) : false
    const note = input.note?.trim() || null
    const needsNote = step.handIn === 'note' || back
    line(
      'note',
      !needsNote || note !== null,
      back
        ? 'An outcome that sends work back needs a note that says what must change.'
        : 'This step hands in a note: say what you did and how you checked it.',
    )
    let document: RoundRecord['document'] = null
    if (step.handIn === 'document') {
      if (mode.remote || mode.structured) {
        if (mode.prebuiltDocument) {
          document = mode.prebuiltDocument
          line('document', true)
        } else {
          line(
            'document',
            false,
            'This step hands in a document; include a "document": { "title", "content" } object in your kettu-step-report block.',
          )
        }
      } else if (input.artifactId === null) {
        line(
          'document',
          false,
          'This step hands in a document artifact; pass its id as artifact_id.',
        )
      } else {
        const since = round.startedAt ?? round.queuedAt
        const preDoc = mode.prechecked?.document
        const written =
          preDoc && preDoc.artifactId === input.artifactId && preDoc.since === since
            ? preDoc.written
            : await (deadline
                ? deadline.race(
                    this.deps.documents.written(input.artifactId, sessionId, since),
                    'verify_document',
                  )
                : this.deps.documents.written(input.artifactId, sessionId, since))
        if (written.ok) {
          document = {
            artifactId: input.artifactId,
            version: written.version,
            title: written.title,
          }
          line('document', true)
        } else {
          line(
            'document',
            false,
            written.why === 'not_found'
              ? `No artifact ${input.artifactId} exists.`
              : written.why === 'not_document'
                ? `${input.artifactId} is not a document artifact; write one of type document.`
                : `This session wrote no version of ${input.artifactId} during this step; write your result into it first.`,
          )
        }
      }
    }
    const lane = task.lanes.find((l) => l.id === round.lane)
    const worktree = mode.remote ? null : (lane?.worktree ?? null)
    const deliverables: StepDeliverable[] = []
    if (input.deliverables && input.deliverables.length > 0) {
      const missing: string[] = []
      const baseFolder = worktree ? worktreeWorkDir(worktree) : task.projectPath
      const preFiles = mode.prechecked?.deliverables
      if (!mode.remote && preFiles && preFiles.baseFolder === baseFolder) {
        for (const checked of preFiles.items) {
          if (checked.item.kind === 'link') {
            deliverables.push({ ...checked.item })
          } else if (checked.exists && checked.path !== null) {
            deliverables.push({ ...checked.item, path: checked.path })
          } else {
            missing.push(checked.item.path)
          }
        }
      } else {
        for (const item of input.deliverables) {
          if (item.kind === 'link') {
            deliverables.push({ ...item })
            continue
          }
          if (mode.remote) {
            // 远端交付物文件位于目标主机文件系统上，不在本机检查存在性。
            deliverables.push({ ...item })
            continue
          }
          const file = path.resolve(baseFolder, item.path)
          const exists = await (deadline
            ? deadline.race(this.exists(file), 'verify_deliverables')
            : this.exists(file))
          if (exists) deliverables.push({ ...item, path: file })
          else missing.push(item.path)
        }
      }
      line(
        'deliverables',
        missing.length === 0,
        `These files you hand over are not there: ${missing.join(', ')}. Pass paths that exist, absolute or from your folder.`,
      )
    }
    const commitSignal = deadline?.signal ?? this.closeController.signal
    const hadMerge = Boolean(worktree && round.merge)
    if (worktree && round.merge) {
      deadline?.throwIfAborted('commit')
      const { merging, conflicts } = await worktreeMergeState(this.deps.git, worktree, commitSignal)
      deadline?.throwIfAborted('commit')
      if (merging || conflicts.length > 0) {
        line(
          'merged',
          false,
          `The merge is not committed yet${conflicts.length > 0 ? `; these files still conflict: ${conflicts.join(', ')}` : ''}. Resolve and commit it.`,
        )
      } else if (round.merge.lanes.length > 0) {
        // The step's own changes are told apart before Kettu merges the other branches' into them.
        const refusal = await checkPaths()
        if (refusal) return refusal
        // Verify resolved branches via ancestry and merge any remaining arrival branches.
        const firstLaneBefore = round.merge.lanes[0]
        const ok = await this.mergeArrivals(task, round, commitSignal)
        if (round.pathBase) {
          // A merge that failed runs again when the step is retried, which records the files anew.
          if (ok) round.pathBase = await this.recordPathBase(task, round)
          else if (round.state === 'stuck') delete round.pathBase
          this.save(task)
        }
        deadline?.throwIfAborted('commit')
        const left = round.merge as RoundRecord['merge']
        if (!ok) {
          line(
            'merged',
            false,
            left?.error ?? 'Could not merge the parallel branch into this folder.',
          )
          return refused()
        }
        if (left && (left.conflicts.length > 0 || left.lanes.length > 0)) {
          const sameBranch = left.lanes[0] === firstLaneBefore
          line(
            'merged',
            false,
            left.conflicts.length > 0
              ? sameBranch
                ? `The merge is not committed yet; these files still conflict: ${left.conflicts.join(', ')}. Resolve and commit it.`
                : `The next branch conflicts in: ${left.conflicts.join(', ')}. Resolve and commit that merge too.`
              : 'The merge is not complete yet. Resolve and commit it.',
          )
        } else line('merged', true)
      } else line('merged', true)
    }
    const splits = splitsNext(task, outcome)
    if (worktree && (round.lane !== MAIN || splits)) {
      const preUncommitted = mode.prechecked?.uncommitted
      const currentKey = worktreeKey(worktree)
      const checked =
        !hadMerge && preUncommitted && preUncommitted.key === currentKey
          ? preUncommitted
          : await worktreeUncommitted(this.deps.git, worktree, commitSignal)
      deadline?.throwIfAborted('commit')
      if (checked.error !== null) {
        line(
          'committed',
          false,
          `Could not check uncommitted changes (${checked.error}). Resolve the git status error and retry reporting.`,
        )
      } else {
        line(
          'committed',
          checked.left.length === 0,
          `Commit your changes before reporting; not committed: ${checked.left.slice(0, 10).join(', ')}.`,
        )
      }
    }
    if (checks.some((c) => !c.ok) || !outcome) return refused()
    const pathsRefusal = await checkPaths(hadMerge ? undefined : mode.prechecked?.outside)
    if (pathsRefusal) return pathsRefusal
    if (round.pathBase || mode.prechecked?.outside) line('allowed_paths', true)

    // Final abort check before mutating task/round state.
    deadline?.throwIfAborted('commit')

    if (hadMerge && worktree) {
      await this.relocateDescendantMergedDeliverables(task, round.lane, worktree, commitSignal)
      deadline?.throwIfAborted('commit')
    }

    const needed = this.picksNeeded(task, round, outcome)
    const facts = needed.length > 0 ? await this.factsFor(task, needed) : null
    deadline?.throwIfAborted('commit')

    const wasUserResumed = this.resumedFromStuck.delete(round.id)
    round.stuck = null
    round.limited = null
    round.reminded = false
    delete round.awaitingUser
    delete round.heldByUser
    round.outcome = outcome.name
    if (outcome.end === null) this.dropEnding(task, round)
    round.note = note
    round.document = document
    if (deliverables.length > 0) round.deliverables = deliverables
    else delete round.deliverables
    if (round.merge) round.merge = null
    const reportSummary = [document?.title, note].filter(Boolean).join('\n')
    if (reportSummary) {
      this.maybeGenerateStepTitle(task, round, reportSummary, {
        directTitle: document?.title ?? null,
      })
    }
    if (back) {
      const key = arrowKey(step.id, outcome.name)
      const limit = (outcome.limit ?? task.workflow.sendBackLimit) + (task.extra[key] ?? 0)
      if ((task.arrows[key] ?? 0) >= limit) {
        this.stick(round, 'send_back_limit', `${step.name} -> ${outcome.name}`)
        this.save(task)
        this.pump()
        return { accepted: true, checks, next: { kind: 'stuck' }, facts: null }
      }
    }
    if (needed.length > 0) {
      round.state = 'picking'
      round.picks = { needed, made: [], refusals: 0 }
      round.reminded = false
      if (wasUserResumed) {
        this.resumedFromStuck.set(round.id, { reason: 'no_pick', detail: null })
      }
      for (const stepId of needed) {
        const waiting = task.waiting.find((w) => w.stepId === stepId)
        if (waiting) waiting.picker = round.id
      }
      this.save(task)
      return {
        accepted: true,
        checks,
        next: { kind: 'pick', steps: needed },
        facts,
      }
    }
    const next = await this.afterReport(task, round)
    if (next.kind === 'retry') {
      const before = checks.findIndex((c) => c.check === 'merged')
      if (before >= 0) checks.splice(before, 1)
      line('merged', false, endMergeRefusal(task, round))
      return refused()
    }
    return { accepted: true, checks, next, facts: null }
  }

  /** Who does the next steps, from the agent that reported. */
  pick(sessionId: string, picks: PickInput[]): Promise<PickResult> {
    return this.locked(async () => {
      const found = this.roundOfSession(sessionId)
      if (!found) throw new HostError('restricted', 'This session does not work on a workflow step')
      const { task, round } = found
      const refuse = (detail: string): PickResult => ({
        accepted: false,
        checks: [{ step: round.stepId, lines: [{ check: 'step', ok: false, detail }] }],
        next: { kind: 'retry' },
      })
      if (
        task.status !== 'running' ||
        task.circuitBreaker?.tripped ||
        round.pausedByCircuitBreaker ||
        (round.state !== 'picking' && !isPickStuck(round)) ||
        !round.picks ||
        !round.by
      ) {
        return refuse('Nothing waits for your pick now.')
      }
      if (round.question) return refuse(formatAskingRejection([], PICK_TOOL, round.question))
      if (isPickStuck(round)) {
        resumeStuckRoundState(round, 'picking', this.now())
        round.limited = null
        round.reminded = false
        round.picks.refusals = 0
      }
      const owed = round.picks.needed.filter((id) => !round.picks!.made.includes(id))
      let agents = this.deps.agents()
      if (this.deps.readAgentOptions) {
        const missingIds = new Set<AgentId>()
        for (const input of picks) {
          if (!owed.includes(input.step) || !input.model) continue
          const matched = agents.find(
            (agent) =>
              agent.id === input.agent &&
              !agent.disabled &&
              !agent.missing &&
              agent.models === null,
          )
          if (matched) missingIds.add(matched.id)
        }
        if (missingIds.size > 0) {
          for (const id of missingIds) {
            await this.deps.readAgentOptions(id).catch(() => {})
          }
          agents = this.deps.agents()
        }
      }
      const inherited = this.inheritedPick(task)
      const pool = effectiveAutoPool(task)
      const allowed = (agent: WorkflowAgent) =>
        this.deps.library.autoPick(agent.id, agent.apiKey).allowed
      const checks: PickResult['checks'] = []
      for (const input of picks) {
        const step = stepOf(task.workflow, input.step)
        if (!step || !owed.includes(input.step)) {
          checks.push({
            step: input.step,
            lines: [
              {
                check: 'step',
                ok: false,
                detail: `Pick only for ${owed.map((id) => `"${id}"`).join(', ')}.`,
              },
            ],
          })
          continue
        }
        const { lines, reviewShared, resolved } = checkPick(
          input,
          step,
          task,
          agents,
          allowed,
          this.now(),
          inherited,
          pool,
        )
        checks.push({
          step: input.step,
          lines: [{ check: 'step', ok: true, detail: null }, ...lines],
        })
        if (lines.some((l) => !l.ok)) continue
        task.ahead[step.id] = {
          by: resolved,
          pickedBy: {
            kind: 'agent',
            stepId: round.stepId,
            roundId: round.id,
            agentId: round.by.agentId,
          },
          reason: input.reason.trim().slice(0, 300) || null,
          roundId: round.id,
        }
        if (reviewShared) round.reviewShared = true
        round.picks.made.push(step.id)
      }
      const refused = checks.some((c) => c.lines.some((l) => !l.ok))
      const still = round.picks.needed.filter((id) => !round.picks!.made.includes(id))
      if (refused) {
        round.picks.refusals++
        if (round.picks.refusals >= MAX_PICK_REFUSALS) {
          this.stick(round, 'picks_refused', null)
          this.save(task)
          this.pump()
          return { accepted: false, checks, next: { kind: 'stuck' } }
        }
      }
      if (still.length > 0) {
        if (!refused) delete round.heldByUser
        this.save(task)
        return {
          accepted: !refused,
          checks,
          next: refused ? { kind: 'retry' } : { kind: 'pick', steps: still },
        }
      }
      delete round.heldByUser
      round.picks.refusals = 0
      const next = await this.afterReport(task, round)
      return { accepted: true, checks, next }
    })
  }

  /** The steps the reporting round must pick for: Auto steps its arrow makes ready now. */
  private picksNeeded(task: TaskRecord, round: RoundRecord, outcome: WorkflowOutcome): string[] {
    // Remote and structured-report rounds cannot call local pick_step_agents; the engine auto-picks.
    if (round.hostId || round.structuredReport) return []
    if (outcome.end !== null || isBackArrow(task.workflow, round.stepId, outcome)) return []
    const candidates: string[] = []
    const reaches = (ids: string[]) => landing(task.workflow, task.skipped ?? [], ids)
    for (const id of reaches(outcome.to)) {
      const step = stepOf(task.workflow, id)
      if (!step) continue
      if (step.by === 'agent') {
        candidates.push(id)
        continue
      }
      // Behind a person's step, the agent before it picks ahead for what follows it.
      for (const o of step.outcomes) {
        if (isBackArrow(task.workflow, step.id, o)) continue
        for (const next of reaches(o.to))
          if (stepOf(task.workflow, next)?.by === 'agent') candidates.push(next)
      }
    }
    const pins = this.deps.library.pins(task.workflowId)
    const agents = this.deps.agents()
    const pool = effectiveAutoPool(task)
    const now = this.now()
    const except = new Set([round.id])
    return [...new Set(candidates)].filter((id) => {
      const step = stepOf(task.workflow, id)
      if (!step) return false
      // Target host is remote: let the engine select a ready agent on the remote host instead.
      if (this.isRemoteStep(task, step)) return false
      if (task.pins[id] || this.effectiveWorkflowPin(task, pins, id) || task.ahead[id]) return false
      if (task.rounds.some((r) => r.stepId === id && r.by !== null)) return false
      // Unpinned steps without an explicit role follow the host default when it can run them.
      if (this.resolveDefaultStepPick(task, step, pins, agents) !== null) return false
      if (!this.joinReady(task, id, except)) return false
      // If a restricted Auto pool has no valid candidate for this step (unavailable or review conflict),
      // skip picking so `advance()` pauses the target step with structured diagnostics instead of
      // making the reporting agent loop into `picks_refused`.
      if (pool !== null) {
        const reviewedDone = step.reviewOf.length > 0 ? reviewed(task, step) : []
        const allowShared = task.allowSharedReviewSteps?.includes(step.id) === true
        const selected = this.selectCandidateFromPool(
          pool,
          step,
          agents,
          now,
          task.ignorePlanLimits === true,
          null,
          allowShared ? [] : reviewedDone,
        )
        if (!selected) return false
      }
      return true
    })
  }

  /** After a report and its picks: the user reviews it, or its arrow is followed. */
  private async afterReport(
    task: TaskRecord,
    round: RoundRecord,
    reporting = true,
  ): Promise<CheckNext> {
    const step = stepOf(task.workflow, round.stepId)!
    if (step.youReview) {
      round.state = 'reviewing'
      round.endedAt = this.now()
      this.leaveWorking(round)
      this.save(task)
      this.pump()
      return { kind: 'review' }
    }
    return this.follow(task, round, reporting)
  }

  /** Closes a round whose outcome is followed now. */
  private settle(task: TaskRecord, round: RoundRecord): void {
    if (round.state === 'done') return
    round.state = 'done'
    this.leaveWorking(round)
    this.stepEvent(task, round, 'ended')
    round.endedAt ??= this.now()
    round.stuck = null
    const key = arrowKey(round.stepId, round.outcome)
    task.arrows[key] = (task.arrows[key] ?? 0) + 1
  }

  /** Forgets an end that waits on its merge, once its round goes another way. */
  private dropEnding(task: TaskRecord, round: RoundRecord): void {
    if (task.ending?.roundId === round.id) task.ending = null
  }

  /**
   * Follows the round's outcome: the next steps, a send back or the task's end. An end whose
   * branches do not merge leaves the round open and answers `retry`; `reporting` says that its
   * agent hears so and resolves it.
   */
  private async follow(
    task: TaskRecord,
    round: RoundRecord,
    reporting = false,
  ): Promise<CheckNext> {
    const step = stepOf(task.workflow, round.stepId)!
    const outcome = outcomeOf(step, round.outcome ?? '')!
    const key = arrowKey(step.id, outcome.name)
    if (outcome.end === null) {
      this.dropEnding(task, round)
      this.settle(task, round)
    }
    let next: CheckNext
    if (outcome.end !== null) {
      const ended = await this.end(task, round, outcome.end, reporting)
      next = ended ? { kind: 'end', end: outcome.end } : { kind: 'retry' }
    } else if (isBackArrow(task.workflow, step.id, outcome)) {
      const target = outcome.to[0]!
      const cutBeside = this.stopFrom(task, target, round.id, [], true)
      if (cutBeside.length > 0) round.cutBeside = cutBeside
      else delete round.cutBeside
      this.activate(task, target, round.lane, {
        sentBack: {
          stepId: step.id,
          roundId: round.id,
          outcome: outcome.name,
          note: round.changed ? round.changed.note : round.note,
          comments: [],
          by: step.by === 'you' || round.changed ? 'person' : 'agent',
          count: task.arrows[key]!,
          limit: (outcome.limit ?? task.workflow.sendBackLimit) + (task.extra[key] ?? 0),
        },
      })
      next = { kind: 'start', steps: [target] }
    } else if (outcome.to.length > 1) {
      await this.split(task, round.lane, outcome.to)
      next = { kind: 'start', steps: [...outcome.to] }
    } else {
      const arrivals =
        round.merge && round.merge.lanes.length > 0
          ? [...new Set([round.lane, ...round.merge.lanes])]
          : [round.lane]
      for (const arrival of arrivals) this.activate(task, outcome.to[0]!, arrival, {})
      if (round.merge) round.merge = null
      next = { kind: 'start', steps: [...outcome.to] }
    }
    if (task.status === 'running') {
      await this.changes.pass(task)
      this.advance(task)
      next = nextOf(task, next)
    }
    this.save(task)
    this.pump()
    return next
  }

  /** Cuts a parallel branch from the lane for each target, which starts there. */
  private async split(task: TaskRecord, laneId: string, targets: string[]): Promise<void> {
    const parent = task.lanes.find((l) => l.id === laneId)!
    const base = parent.worktree ? await this.laneBaseForSplit(parent.worktree) : null
    for (const target of targets) {
      const id = `${target}~${task.lanes.length}`
      task.lanes.push({
        id,
        parent: parent.id,
        worktree: null,
        base,
        state: 'open',
        createdAt: this.now(),
      })
      this.activate(task, target, id, {})
    }
  }

  /**
   * A send back or retrigger at `target` stops what came after it: live rounds in `reached`,
   * downstream waiting arrivals from affected branches, and abandoned parallel branches. Sibling
   * branch arrivals waiting at a downstream join and any lanes listed in `keepLanes` stay intact.
   */
  private stopFrom(
    task: TaskRecord,
    target: string,
    except: string,
    keepLanes: readonly string[] = [],
    captureBeside = false,
  ): CutBranch[] {
    const reached = forwardReach(task.workflow, target)
    reached.add(target)
    const exceptRound = task.rounds.find((r) => r.id === except)
    const ownLanes = new Set<string>(
      exceptRound ? [exceptRound.lane, ...(exceptRound.merge?.lanes ?? [])] : [],
    )
    const isOwnLane = (laneId: string): boolean => ownLanes.has(laneId)
    const beside: CutBranch[] = []
    for (const round of task.rounds) {
      if (round.id === except || !LIVE.has(round.state) || !reached.has(round.stepId)) continue
      if (captureBeside && !isOwnLane(round.lane)) {
        const cut = cutOf(round)
        const ahead: Record<string, HeldPick & { roundId: string | null }> = {}
        for (const [aheadStepId, held] of Object.entries(task.ahead)) {
          if (held.roundId === round.id && reached.has(aheadStepId)) {
            ahead[aheadStepId] = structuredClone(held)
          }
        }
        beside.push({
          stepId: round.stepId,
          arrivals: [round.lane, ...(round.merge?.lanes ?? [])],
          ...(cut ? { cut } : {}),
          ...(Object.keys(ahead).length > 0 ? { ahead } : {}),
          ...(!cut && round.launch ? { launch: structuredClone(round.launch) } : {}),
          held: true,
          sentBack: round.sentBack ? structuredClone(round.sentBack) : null,
          retryNote: round.retryNote,
          ...(round.userInput ? { userInput: structuredClone(round.userInput) } : {}),
        })
      }
      this.stopRound(task, round)
    }
    const ending = task.rounds.find((r) => r.id === task.ending?.roundId)
    if (ending && ending.id !== except && reached.has(ending.stepId)) task.ending = null
    if (task.ending?.stepId && reached.has(task.ending.stepId)) task.ending = null
    const passedBefore = { ...task.passed }
    forgetPassed(task, reached)
    const keep = new Set<string>(keepLanes)
    const exceptLane = task.rounds.find((r) => r.id === except)?.lane
    if (exceptLane) keep.add(exceptLane)

    const laneAffected = (laneId: string, seen = new Set<string>()): boolean => {
      if (seen.has(laneId)) return false
      seen.add(laneId)
      if (keep.has(laneId)) return true
      const users = task.rounds.filter((r) => r.lane === laneId)
      if (users.length > 0) return users.some((r) => reached.has(r.stepId))
      if (laneId === MAIN) return false
      const lane = task.lanes.find((l) => l.id === laneId)
      if (!lane) return false
      const sep = lane.id.lastIndexOf('~')
      const originStepId = sep > 0 ? lane.id.slice(0, sep) : null
      if (!originStepId || !reached.has(originStepId)) return false
      if (lane.parent && lane.parent !== MAIN && laneAffected(lane.parent, seen)) return true
      return task.workflow.steps.some(
        (step) =>
          reached.has(step.id) &&
          step.outcomes.some((o) => o.to.length > 1 && o.to.includes(originStepId)),
      )
    }

    const remainingWaiting: WaitingRecord[] = []
    for (const waiting of task.waiting) {
      if (!reached.has(waiting.stepId)) {
        remainingWaiting.push(waiting)
        continue
      }
      if (captureBeside) {
        const droppedBeside = waiting.arrivals.filter(
          (laneId) => (waiting.stepId === target || laneAffected(laneId)) && !isOwnLane(laneId),
        )
        if (droppedBeside.length > 0) {
          const finishedArrival =
            !waiting.heldAtStart &&
            !waiting.launch &&
            droppedBeside.every((laneId) => {
              const fromRound = task.rounds.some((r) => {
                if (
                  r.state !== 'done' ||
                  r.notRedone ||
                  (r.lane !== laneId && !(r.merge?.lanes.includes(laneId) ?? false))
                ) {
                  return false
                }
                const doneStep = stepOf(task.workflow, r.stepId)
                const outcome = doneStep ? outcomeOf(doneStep, r.outcome ?? '') : undefined
                return outcome
                  ? landing(task.workflow, task.skipped ?? [], outcome.to).includes(waiting.stepId)
                  : false
              })
              if (fromRound) return true
              return Object.entries(passedBefore).some(([passedId, passed]) => {
                if (!passed.arrivals.includes(laneId)) return false
                const way = wayForward(task.workflow, passedId)
                return way
                  ? landing(task.workflow, task.skipped ?? [], way.to).includes(waiting.stepId)
                  : false
              })
            })
          beside.push({
            stepId: waiting.stepId,
            arrivals: droppedBeside,
            ...(waiting.cut ? { cut: waiting.cut } : {}),
            ...(waiting.launch ? { launch: structuredClone(waiting.launch) } : {}),
            ...(!finishedArrival ? { held: true } : {}),
            sentBack: waiting.sentBack ? structuredClone(waiting.sentBack) : null,
            retryNote: waiting.retryNote,
            ...(waiting.userInput ? { userInput: structuredClone(waiting.userInput) } : {}),
          })
        }
      }
      if (waiting.stepId === target) continue
      const keptArrivals = waiting.arrivals.filter((laneId) => !laneAffected(laneId))
      if (keptArrivals.length === 0) continue
      waiting.arrivals = keptArrivals
      unblockWaiting(waiting)
      delete waiting.launch
      if (waiting.picker) {
        const pickerRound = task.rounds.find((r) => r.id === waiting.picker)
        if (!pickerRound || reached.has(pickerRound.stepId) || pickerRound.state === 'stopped') {
          waiting.picker = null
        }
      }
      if (waiting.sentBack && reached.has(waiting.sentBack.stepId)) {
        waiting.sentBack = null
      }
      remainingWaiting.push(waiting)
    }
    task.waiting = remainingWaiting

    for (const stepId of reached) delete task.ahead[stepId]
    const waitingLanes = new Set<string>()
    for (const waiting of task.waiting) {
      for (const laneId of waiting.arrivals) waitingLanes.add(laneId)
    }
    for (const lane of task.lanes) {
      if (
        lane.id === MAIN ||
        keep.has(lane.id) ||
        waitingLanes.has(lane.id) ||
        lane.state !== 'open'
      ) {
        continue
      }
      const users = task.rounds.filter((r) => r.lane === lane.id)
      if (users.length > 0) {
        if (users.every((r) => reached.has(r.stepId))) lane.state = 'abandoned'
      } else if (laneAffected(lane.id)) {
        lane.state = 'abandoned'
      }
    }
    return beside
  }

  private leaveWorking(round: RoundRecord): void {
    round.asking = false
    delete round.awaitingUser
    delete round.heldByUser
    delete round.question
    this.clearRoundUserTracking(round.id)
    this.pendingDispatch.delete(round.id)
    this.deliveredDispatch.delete(round.id)
    this.remoteRuntime.delete(round.id)
    if (round.sessionId && !round.hostId) this.deps.sessions.withdrawPending(round.sessionId)
  }

  private stopRoundSession(task: TaskRecord, round: RoundRecord): void {
    if (!round.sessionId) return
    if (round.hostId) void this.remoteStops.stopNow(task, round, round.hostId, round.sessionId)
    else void this.deps.sessions.cancel(round.sessionId).catch(() => {})
  }

  private stopRound(task: TaskRecord, round: RoundRecord): void {
    round.state = 'stopped'
    round.endedAt ??= this.now()
    round.stuck = null
    round.limited = null
    delete round.pausedByCircuitBreaker
    this.interruptedRemoteOnBoot.delete(round.id)
    this.leaveWorking(round)
    this.stopRoundSession(task, round)
  }

  private stick(round: RoundRecord, reason: StuckReason, detail: string | null): void {
    round.state = 'stuck'
    round.endedAt ??= this.now()
    round.stuck = { reason, detail: detail?.slice(0, 2_000) ?? null }
    this.leaveWorking(round)
  }

  /**
   * Ends the task; any non-main or pending join branches merge into the task's own first on done.
   * False when they do not merge: `task.ending` says why, and every step stays as it was.
   */
  private async end(
    task: TaskRecord,
    round: Pick<RoundRecord, 'id' | 'lane' | 'merge'>,
    end: TaskEnd,
    reporting = false,
  ): Promise<boolean> {
    const main = task.lanes.find((l) => l.id === MAIN)!
    if (end === 'done' && main.worktree) {
      const pendingLaneIds = this.lanesToMergeOnEnd(round)
      // The merge another step's end waits on may be half done in the task's folder.
      if (pendingLaneIds.length > 0 || task.ending) {
        const closeSignal = this.closeController.signal
        const mergeState = await worktreeMergeState(this.deps.git, main.worktree, closeSignal)
        if (closeSignal.aborted) return false
        if (mergeState.merging || mergeState.conflicts.length > 0) {
          const activeLane =
            pendingLaneIds.find((id) => {
              const lane = task.lanes.find((l) => l.id === id)
              return lane && lane.state !== 'merged' && lane.state !== 'removed'
            }) ??
            pendingLaneIds[0] ??
            MAIN
          const error =
            mergeState.conflicts.length > 0
              ? null
              : 'The merge is not committed yet. Resolve and commit it before retrying.'
          if (round.merge) {
            round.merge.conflicts = mergeState.conflicts
            round.merge.error = error
          }
          const other = task.rounds.find((r) => r.id === task.ending?.roundId)
          // An agent that reports meanwhile leaves the merge to the step that is resolving it.
          if (reporting && other && other.id !== round.id && LIVE.has(other.state)) return false
          task.ending = {
            roundId: round.id,
            end,
            lane: activeLane,
            conflicts: mergeState.conflicts,
            error,
            ...(reporting ? { byAgent: true as const } : {}),
          }
          return false
        }
        const mainWorktree = main.worktree
        const mainMergeKey = worktreeKey(mainWorktree)
        for (const laneId of pendingLaneIds) {
          if (closeSignal.aborted) return false
          const lane = task.lanes.find((l) => l.id === laneId)
          if (!lane || lane.id === MAIN || !lane.worktree) {
            if (round.merge) {
              round.merge.lanes = round.merge.lanes.filter((id) => id !== laneId)
            }
            continue
          }
          if (lane.state === 'merged' || lane.state === 'removed') {
            if (round.merge) {
              round.merge.lanes = round.merge.lanes.filter((id) => id !== laneId)
            }
            continue
          }
          const sourceWorktree = lane.worktree
          const result = await this.withWorktreeMergeLock(mainMergeKey, () =>
            mergeWorktreeBranch(
              this.deps.git,
              mainWorktree,
              sourceWorktree,
              `Merge ${sourceWorktree.branch}`,
              closeSignal,
            ),
          )
          if (closeSignal.aborted) return false
          if (!result.merged) {
            if (round.merge) {
              round.merge.conflicts = result.conflicts
              round.merge.error = result.error
            }
            task.ending = {
              roundId: round.id,
              end,
              lane: lane.id,
              conflicts: result.conflicts,
              error: result.error,
              ...(reporting ? { byAgent: true as const } : {}),
            }
            return false
          }
          lane.state = 'merged'
          if (round.merge) {
            round.merge.lanes = round.merge.lanes.filter((id) => id !== laneId)
          }
          await this.relocateMergedDeliverables(task, sourceWorktree, mainWorktree, closeSignal)
        }
        if (round.merge && round.merge.lanes.length === 0) {
          round.merge = null
        }
      }
      await this.relocateDescendantMergedDeliverables(
        task,
        MAIN,
        main.worktree,
        this.closeController.signal,
      )
    }
    for (const other of task.rounds) {
      if (other.id === round.id) this.settle(task, other)
      else if (LIVE.has(other.state)) this.stopRound(task, other)
    }
    task.waiting = []
    task.ahead = {}
    this.finish(task, end)
    return true
  }

  private finish(task: TaskRecord, end: TaskEnd | null): void {
    const now = this.now()
    task.status = end ?? 'cancelled'
    task.end = end
    task.ending = null
    task.endedAt = now
    task.unread = true
    settleTrippedBreakerPause(task, now)
    for (const round of task.rounds) delete round.pausedByCircuitBreaker
    for (const lane of task.lanes)
      if (lane.id !== MAIN && lane.state === 'open') lane.state = 'abandoned'
    this.armBreakerTimer()
    this.syncRemoteEvents()
    void this.branches.clean(task)
    if (task.status === 'cancelled') {
      this.deps.agentInbox?.resolveOpenForTask(task.id, inboxSessionIdsOf(task), {
        label: 'Cancelled',
        outcome: 'Task cancelled',
      })
    } else {
      this.deps.agentInbox?.resolveOpenForTask(task.id, inboxSessionIdsOf(task), {
        kinds: ['failed'],
        autoGeneratedOnly: true,
        label: 'Resolved',
        outcome: task.status === 'done' ? 'Task completed' : 'Task ended',
      })
    }
    this.deps.events.attention(summaryOf(task), 'ended')
    this.deliver(task)
  }

  /** Tells the conversation a task started from how it ended. */
  private deliver(task: TaskRecord): void {
    if (!task.from) return
    try {
      const written = task.workflowSource === 'agent'
      this.deps.events.ended?.(this.view(task), written, this.endAnswered)
    } catch (error) {
      this.deps.log('warn', `Could not deliver task ${task.id}: ${(error as Error).message}`)
    }
  }

  /** What removing a branch worktree that stayed would lose. */
  async inspectWorktree(taskId: string, lane: string): Promise<WorktreeInspection> {
    const state = await this.branches.inspect(this.task(taskId), lane)
    if (!state) throw new HostError('conflict', t('worktree.changedSinceInspected'))
    return state
  }

  /** The worktrees that stay on disk when the task is deleted. */
  leftWorktrees(taskId: string): Promise<TaskLeftWorktree[]> {
    return this.branches.left(this.task(taskId))
  }

  /** Removes a worktree an ended task has on disk, as the user was shown it. */
  async removeWorktree(
    taskId: string,
    lane: string,
    expected: WorktreeInspection,
  ): Promise<TaskWorktreeRemoved> {
    const task = this.task(taskId)
    const result = await this.branches.removeKept(task, lane, expected)
    if (!result) throw new HostError('conflict', t('worktree.changedSinceInspected'))
    return {
      task: this.view(task),
      ...(result.removed ? {} : { kept: result.kept }),
      ...(result.saved ? { saved: result.saved } : {}),
    }
  }

  // What the user does.

  /** Approves what a step handed in, or sends it back to the same step. */
  review(
    taskId: string,
    roundId: string,
    approve: boolean,
    note: string | null,
  ): Promise<TaskView> {
    return this.locked(async () => {
      const { task, round } = this.mustRound(taskId, roundId)
      if (round.state !== 'reviewing') throw new HostError('conflict', t('tasks.notReviewing'))
      if (approve) {
        await this.follow(task, round)
        return this.view(task)
      }
      const text = note?.trim() || null
      const comments = round.document
        ? await this.deps.documents.openComments(round.document.artifactId).catch(() => [])
        : []
      // The next round must have something to fix.
      if (text === null && comments.length === 0) throw invalidParams(t('tasks.sendBackEmpty'))
      const key = arrowKey(round.stepId, null)
      task.arrows[key] = (task.arrows[key] ?? 0) + 1
      this.dropEnding(task, round)
      round.state = 'done'
      this.leaveWorking(round)
      this.stepEvent(task, round, 'ended')
      for (const [stepId, held] of Object.entries(task.ahead)) {
        if (held.roundId === round.id) delete task.ahead[stepId]
      }
      for (const waiting of task.waiting) if (waiting.picker === round.id) waiting.picker = null
      this.activate(task, round.stepId, round.lane, {
        sentBack: {
          stepId: round.stepId,
          roundId: round.id,
          outcome: null,
          note: text,
          comments,
          by: 'person',
          count: task.arrows[key]!,
          limit: task.workflow.sendBackLimit,
        },
      })
      this.advance(task)
      this.save(task)
      this.pump()
      return this.view(task)
    })
  }

  /** The user's answer on a person's step. */
  answer(
    taskId: string,
    roundId: string,
    outcomeName: string,
    note: string | null,
  ): Promise<TaskView> {
    return this.locked(async () => {
      const { task, round } = this.mustRound(taskId, roundId)
      if (round.state !== 'person') throw new HostError('conflict', t('tasks.notPerson'))
      const step = stepOf(task.workflow, round.stepId)!
      const outcome = outcomeOf(step, outcomeName)
      if (!outcome)
        throw invalidParams(t('tasks.noOutcome', { step: step.name, outcome: outcomeName }))
      round.outcome = outcome.name
      round.note = note?.trim() || null
      round.startedAt ??= round.queuedAt
      await this.follow(task, round)
      return this.view(task)
    })
  }

  private async materializeInputAttachments(
    attachments: readonly StepInputAttachment[] | undefined,
  ): Promise<{ materialized: StepInputAttachment[]; releaseIds: string[] }> {
    if (!attachments || attachments.length === 0) {
      return { materialized: [], releaseIds: [] }
    }
    const resolvedById = new Map<string, MaterializedStepAttachment>()
    const materialized: StepInputAttachment[] = []
    const releaseIds: string[] = []
    for (const att of attachments) {
      if (att.attachmentId !== undefined) {
        if (!this.deps.attachments) {
          throw invalidParams(t('session.noAttachments'))
        }
        let resolved = resolvedById.get(att.attachmentId)
        if (!resolved) {
          resolved = await this.deps.attachments.materialize(att.attachmentId)
          resolvedById.set(att.attachmentId, resolved)
          releaseIds.push(att.attachmentId)
        }
        const mimeType = att.mimeType ?? resolved.mimeType ?? undefined
        materialized.push({
          kind: att.kind,
          name: att.name,
          path: resolved.path,
          attachmentId: att.attachmentId,
          ...(mimeType ? { mimeType } : {}),
          ...(att.dataUrl ? { dataUrl: att.dataUrl } : {}),
        })
      } else {
        materialized.push({ ...att })
      }
    }
    return { materialized, releaseIds }
  }

  private async releaseInputAttachments(ids: readonly string[]): Promise<void> {
    if (ids.length === 0 || !this.deps.attachments?.release) return
    await this.deps.attachments.release(ids).catch((error: unknown) => {
      this.deps.log(
        'warn',
        `Could not release workflow step attachments: ${(error as Error).message}`,
      )
    })
  }

  /**
   * Fallback resolver for local step launches if a stored round ever holds an `attachmentId`
   * without a materialized host `path`. Runs disk I/O outside `this.locked`.
   */
  private async resolveLocalPromptAttachments(
    taskId: string,
    roundId: string,
    task: TaskRecord,
    round: RoundRecord,
  ): Promise<StepAttachmentResolver | undefined> {
    if (!this.deps.attachments) return undefined
    const missingIds = await this.locked(() => {
      if (!this.isStartingRound(taskId, roundId, task, round)) return []
      const ids = new Set<string>()
      for (const att of collectPromptAttachments(task, round)) {
        if (att.attachmentId && !att.path) ids.add(att.attachmentId)
      }
      return [...ids]
    })
    if (missingIds.length === 0) return undefined
    const resolvedPaths = new Map<string, string>()
    for (const id of missingIds) {
      try {
        const materialized = await this.deps.attachments.materialize(id)
        resolvedPaths.set(id, materialized.path)
      } catch (error) {
        this.deps.log(
          'warn',
          `Could not materialize workflow attachment ${id}: ${(error as Error).message}`,
        )
      }
    }
    if (resolvedPaths.size === 0) return undefined
    return (att) => {
      if (!att.attachmentId || att.path) return undefined
      return resolvedPaths.get(att.attachmentId)
    }
  }

  /**
   * Resolves coordinator-hosted uploaded attachments for remote worker steps so the remote agent
   * receives bounded UTF-8 file text inline rather than an unreachable coordinator filesystem path.
   */
  private async resolveRemotePromptAttachments(
    taskId: string,
    roundId: string,
    task: TaskRecord,
    round: RoundRecord,
    coordinatorName: string,
  ): Promise<StepAttachmentResolver | undefined> {
    const uploaded = await this.locked(() => {
      if (!this.isStartingRound(taskId, roundId, task, round)) return []
      const seen = new Set<string>()
      const out: StepInputAttachment[] = []
      for (const att of collectPromptAttachments(task, round)) {
        if (!att.attachmentId || seen.has(att.attachmentId)) continue
        seen.add(att.attachmentId)
        out.push({ ...att })
      }
      return out
    })
    if (uploaded.length === 0) return undefined

    const resolved = new Map<string, ResolvedStepAttachment>()
    let remainingBytes = REMOTE_ATTACHMENT_TOTAL_BYTES
    for (const att of uploaded) {
      const id = att.attachmentId!
      let effectivePath = att.path
      if (!effectivePath && this.deps.attachments) {
        try {
          effectivePath = (await this.deps.attachments.materialize(id)).path
        } catch {
          effectivePath = undefined
        }
      }
      if (effectivePath && this.deps.attachments?.readRemoteText && remainingBytes > 0) {
        const budget = Math.min(REMOTE_ATTACHMENT_MAX_BYTES, remainingBytes)
        const text = await this.deps.attachments.readRemoteText(
          { ...att, path: effectivePath },
          budget,
        )
        if (text !== null) {
          remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(text, 'utf8'))
          resolved.set(id, { path: null, text })
          continue
        }
      }
      resolved.set(id, {
        path: null,
        note: `stored on coordinator "${coordinatorName}"`,
      })
    }
    return (att) => (att.attachmentId ? resolved.get(att.attachmentId) : undefined)
  }

  /**
   * Submits user input (text, attachments, optional quick choice) on an `input` (`by: you`) step,
   * injecting it into downstream context and immediately triggering the next step(s).
   */
  triggerInput(
    taskId: string,
    params: {
      stepId: string
      roundId?: string
      text?: string
      choice?: string
      outcome?: string
      attachments?: StepInputAttachment[]
    },
  ): Promise<TaskView> {
    return this.locked(async () => {
      const task = this.task(taskId)
      if (task.status !== 'running') throw new HostError('conflict', t('tasks.ended'))
      if (task.circuitBreaker?.tripped) throw new HostError('conflict', t('tasks.pausedByBreaker'))
      const round = params.roundId
        ? this.mustRound(taskId, params.roundId).round
        : task.rounds.findLast((r) => r.stepId === params.stepId && r.state === 'person')
      if (!round || round.stepId !== params.stepId || round.state !== 'person') {
        throw new HostError('conflict', t('tasks.notPerson'))
      }
      const step = stepOf(task.workflow, round.stepId)!
      const resolved = resolvePersonTriggerInput(round.userInput, params)
      const { text, choice } = resolved
      if (step.input?.allowAttachments === false && resolved.totalAttachmentCount > 0) {
        throw invalidParams(t('tasks.attachmentsNotAllowed'))
      }
      if (
        step.input?.required === true &&
        !text &&
        !choice &&
        resolved.totalAttachmentCount === 0
      ) {
        throw invalidParams(t('tasks.inputRequired'))
      }
      const outcome = params.outcome
        ? outcomeOf(step, params.outcome)
        : choice && outcomeOf(step, choice)
          ? outcomeOf(step, choice)
          : step.outcomes.length === 1
            ? step.outcomes[0]
            : undefined
      if (!outcome) {
        throw invalidParams(
          params.outcome
            ? t('tasks.noOutcome', { step: step.name, outcome: params.outcome })
            : t('tasks.outcomeRequired', { step: step.name }),
        )
      }
      const { materialized: materializedNew, releaseIds } = await this.materializeInputAttachments(
        resolved.newAttachments,
      )
      const attachments = combinePersonTriggerAttachments(resolved, materializedNew)
      const userInput: StepUserInput = {
        text: text || null,
        at: this.now(),
        ...(choice ? { choice } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
      }
      round.userInput = userInput
      this.dropUnreadMark(task)
      const noteParts = [choice && choice !== outcome.name ? choice : null, text || null].filter(
        Boolean,
      )
      round.outcome = outcome.name
      round.note = noteParts.length > 0 ? noteParts.join('\n\n') : null
      round.startedAt ??= round.queuedAt
      const summary = [choice, text].filter(Boolean).join(' · ')
      if (summary) {
        this.maybeGenerateStepTitle(task, round, summary, {
          directTitle: cutText(firstLine(summary), 48),
        })
      }
      await this.follow(task, round)
      await this.releaseInputAttachments(releaseIds)
      return this.view(task)
    })
  }

  /**
   * Explicitly completes an active `collab` (interactive) step and advances to the chosen or sole
   * downstream branch without relying on the agent guessing when collaboration is finished.
   */
  async completeStep(
    taskId: string,
    params: {
      stepId: string
      roundId?: string
      outcome?: string
      note?: string
    },
  ): Promise<TaskView> {
    // Asked before the lock is taken, which must not wait for another computer.
    const before = this.tasks.get(taskId)
    const asked = before?.rounds.findLast((r) =>
      params.roundId ? r.id === params.roundId : r.stepId === params.stepId && LIVE.has(r.state),
    )
    const remoteOutside =
      before?.status === 'running' &&
      asked &&
      LIVE.has(asked.state) &&
      !isPathsStuck(asked) &&
      isInteractiveStep(before, asked.stepId)
        ? await this.remoteOutsideFiles(before, asked)
        : null
    return this.locked(async () => {
      const task = this.task(taskId)
      if (task.status !== 'running') throw new HostError('conflict', t('tasks.ended'))
      if (task.circuitBreaker?.tripped) throw new HostError('conflict', t('tasks.pausedByBreaker'))
      const step = stepOf(task.workflow, params.stepId)
      if (!step) throw notFound(t('tasks.noStep'))
      if (!isInteractiveStep(task, step.id)) {
        throw new HostError('conflict', t('tasks.notCollab'))
      }
      const round = params.roundId
        ? this.mustRound(taskId, params.roundId).round
        : task.rounds.findLast((r) => r.stepId === params.stepId && LIVE.has(r.state))
      if (!round || round.stepId !== params.stepId || !LIVE.has(round.state)) {
        throw new HostError('conflict', t('tasks.notCollab'))
      }
      // Another round took over while the paired computer answered for the one before.
      if (round.hostId && round !== asked) throw new HostError('conflict', t('tasks.notCollab'))
      const outcome = params.outcome
        ? outcomeOf(step, params.outcome)
        : step.outcomes.length === 1
          ? step.outcomes[0]
          : undefined
      if (!outcome) {
        throw invalidParams(
          params.outcome
            ? t('tasks.noOutcome', { step: step.name, outcome: params.outcome })
            : t('tasks.outcomeRequired', { step: step.name }),
        )
      }
      // Completing a step already stopped for its paths means the user has seen the files listed.
      if (!isPathsStuck(round)) {
        const outside =
          remoteOutside ?? (await this.outsideFiles(task, round, this.closeController.signal))
        if (outside.error !== null) throw new HostError('conflict', outside.error)
        if (outside.files.length > 0) {
          this.stickOutside(task, round, outside)
          this.stopRoundSession(task, round)
          return this.view(task)
        }
      }
      const prevOutcome = round.outcome
      const prevNote = round.note
      round.outcome = outcome.name
      const note = params.note?.trim() || null
      if (note !== null) round.note = note
      const next = await this.afterReport(task, round, false)
      if (next.kind === 'retry') {
        if (task.ending?.roundId !== round.id) {
          round.outcome = prevOutcome
          round.note = prevNote
          this.save(task)
        }
        return this.view(task)
      }
      this.leaveWorking(round)
      const roundDirty = finalizeCompletedRound(round, this.now())
      this.stopRoundSession(task, round)
      this.resolveRoundFailedInbox(round, 'Resolved', 'Step completed')
      if (note) this.maybeGenerateStepTitle(task, round, note)
      if (roundDirty) this.save(task, { touchUpdatedAt: false })
      return this.view(task)
    })
  }

  /**
   * Retriggers any step (completed, waiting, stuck, or on an ended task) with new user instructions
   * and/or attachments, stopping downstream work and re-running from this step forward.
   */
  retriggerStep(
    taskId: string,
    params: {
      stepId: string
      text?: string
      attachments?: StepInputAttachment[]
      outcome?: string
      choice?: string
    },
  ): Promise<TaskView> {
    return this.locked(async () => {
      const task = this.task(taskId)
      if (task.circuitBreaker?.tripped) throw new HostError('conflict', t('tasks.pausedByBreaker'))
      const step = stepOf(task.workflow, params.stepId)
      if (!step) throw notFound(t('tasks.noStep'))
      const text = params.text?.trim() || ''
      const choice = params.choice?.trim() || null
      const rawAttachments = params.attachments ?? []
      if (
        step.by === 'you' &&
        step.input?.allowAttachments === false &&
        rawAttachments.length > 0
      ) {
        throw invalidParams(t('tasks.attachmentsNotAllowed'))
      }
      const hasInput = Boolean(text || choice || rawAttachments.length > 0)
      let personOutcome: WorkflowOutcome | undefined
      if (step.by === 'you' && (hasInput || params.outcome !== undefined)) {
        if (params.outcome !== undefined) {
          personOutcome = outcomeOf(step, params.outcome)
          if (!personOutcome) {
            throw invalidParams(t('tasks.noOutcome', { step: step.name, outcome: params.outcome }))
          }
        } else if (choice && outcomeOf(step, choice)) {
          personOutcome = outcomeOf(step, choice)
        } else if (step.outcomes.length === 1) {
          personOutcome = step.outcomes[0]
        }
        if (personOutcome && step.input?.required === true && !hasInput) {
          throw invalidParams(t('tasks.inputRequired'))
        }
      }
      const { materialized: attachments, releaseIds } =
        await this.materializeInputAttachments(rawAttachments)
      const userInput: StepUserInput | null = hasInput
        ? {
            text: text || null,
            at: this.now(),
            ...(choice ? { choice } : {}),
            ...(attachments.length > 0 ? { attachments } : {}),
          }
        : null

      const passed = task.status === 'running' ? this.changes.undoPass(task, step.id) : null
      putBack(task, step.id)
      reopenEndedTask(task, this.now())

      const isReusableLane = (id: string): boolean =>
        task.lanes.some((l) => l.id === id && (l.id === MAIN || l.state === 'open'))
      const prevRound = task.rounds.findLast((r) => r.stepId === step.id)
      const currentWaiting = task.waiting.find((w) => w.stepId === step.id)
      const waitingArrivals = currentWaiting ? currentWaiting.arrivals.filter(isReusableLane) : []
      const reuseArrivals: string[] = passed ? [...passed.arrivals] : []
      if (passed) {
        // What came after it has been stopped.
      } else if (waitingArrivals.length > 0) {
        reuseArrivals.push(...waitingArrivals)
      } else if (prevRound && isReusableLane(prevRound.lane)) {
        reuseArrivals.push(prevRound.lane)
        for (const mergeLane of prevRound.merge?.lanes ?? []) {
          if (isReusableLane(mergeLane) && !reuseArrivals.includes(mergeLane)) {
            reuseArrivals.push(mergeLane)
          }
        }
      } else {
        reuseArrivals.push(MAIN)
      }

      if (!passed) this.stopFrom(task, step.id, '', reuseArrivals)
      for (const arrival of reuseArrivals) {
        this.activate(task, step.id, arrival, {
          retryNote: text || null,
          userInput,
        })
      }
      this.advance(task)

      if (personOutcome) {
        const fresh = task.rounds.findLast((r) => r.stepId === step.id && r.state === 'person')
        if (fresh) {
          fresh.userInput = userInput ?? { text: null, at: this.now() }
          const noteParts = [
            choice && choice !== personOutcome.name ? choice : null,
            text || null,
          ].filter(Boolean)
          fresh.outcome = personOutcome.name
          fresh.note = noteParts.length > 0 ? noteParts.join('\n\n') : null
          fresh.startedAt ??= fresh.queuedAt
          const summary = [choice, text].filter(Boolean).join(' · ')
          if (summary) {
            this.maybeGenerateStepTitle(task, fresh, summary, {
              directTitle: cutText(firstLine(summary), 48),
            })
          }
          await this.follow(task, fresh)
          this.armBreakerTimer()
          await this.releaseInputAttachments(releaseIds)
          return this.view(task)
        }
      }

      this.save(task)
      this.armBreakerTimer()
      this.syncRemoteEvents()
      this.pump()
      await this.releaseInputAttachments(releaseIds)
      return this.view(task)
    })
  }

  /** Leaves a step out, or takes it in again. */
  skipStep(
    taskId: string,
    stepId: string,
    skip: boolean,
    options?: ChangeOptions,
  ): Promise<TaskView> {
    return this.changes.skipStep(taskId, stepId, skip, options)
  }

  /** Ends the task as done where it is. */
  finishEarly(taskId: string, options?: ChangeOptions): Promise<TaskView> {
    return this.changes.finishEarly(taskId, options)
  }

  /** Gives a finished step another of its outcomes, and goes on from there. */
  changeOutcome(
    taskId: string,
    stepId: string,
    outcome: string,
    note: string | null,
    options?: ChangeOptions,
  ): Promise<TaskView> {
    return this.changes.changeOutcome(taskId, stepId, outcome, note, options)
  }

  /** Called when the user renames a step session, locking its dynamic title suffix while preserving prefix. */
  stepRenamed(sessionId: string, title: string | null): void {
    void this.locked(() => {
      const found = this.roundOfSession(sessionId)
      if (!found) return
      const { task, round } = found
      round.generatedTitle = title
      if (title !== null) round.titleLocked = true
      else delete round.titleLocked
      this.save(task, { touchUpdatedAt: false })
    })
  }

  /** Lets a step that waits for the user go on, with a note for its agent. */
  retry(taskId: string, stepId: string, note: string | null): Promise<TaskView> {
    return this.locked(() => this.retryUnlocked(taskId, stepId, note))
  }

  /** 须在持有 `this.locked()` 锁的上下文中调用，避免被 `reopenRound()` 等持锁入口调用时发生自死锁。 */
  private async retryUnlocked(
    taskId: string,
    stepId: string,
    note: string | null,
  ): Promise<TaskView> {
    const task = this.task(taskId)
    if (task.status !== 'running') throw new HostError('conflict', t('tasks.ended'))
    if (task.circuitBreaker?.tripped) throw new HostError('conflict', t('tasks.pausedByBreaker'))
    const text = note?.trim() || null
    const ending = task.ending
    if (ending?.stepId === stepId) {
      await this.changes.retryEnd(task)
      return this.view(task)
    }
    const endingRound = task.rounds.find((r) => r.id === ending?.roundId)
    if (ending && endingRound?.stepId === stepId) {
      const hadAgentOwner = ending.byAgent === true
      const wasWorking = WORKING.has(endingRound.state)
      const ended = await this.end(task, endingRound, ending.end)
      if (ended && wasWorking) this.stopRoundSession(task, endingRound)
      // An agent that gave up on the conflicts goes on with them, with the user's note.
      if (ended || !canResumeStuckEndMerge(hadAgentOwner, endingRound) || !task.ending) {
        this.save(task)
        this.pump()
        return this.view(task)
      }
      task.ending.byAgent = true
    }
    const held = task.rounds.findLast(
      (r) => r.stepId === stepId && WORKING.has(r.state) && r.limited,
    )
    const userHeld = held
      ? undefined
      : task.rounds.findLast((r) => r.stepId === stepId && isUserHeldRound(r))
    const resumable = held ?? userHeld
    const round = task.rounds.findLast((r) => r.stepId === stepId && r.state === 'stuck')
    if (resumable) {
      // It goes on in its session now; a limit still used up holds it again.
      const wasUserHeld = resumable === userHeld
      resumable.limited = null
      delete resumable.heldByUser
      delete resumable.awaitingUser
      resumable.reminded = false
      resumable.resumedAt = this.now()
      if (wasUserHeld && resumable.picks) resumable.picks.refusals = 0
      resumable.retryNote = text
      this.clearRoundUserTracking(resumable.id)
      this.resolveRoundFailedInbox(resumable, 'Retried', 'Step retried')
      const message = resumableRetryMessage(task, resumable, wasUserHeld, text)
      if (resumable.sessionId) {
        if (resumable.hostId) {
          if (wasUserHeld) {
            recordRemoteUserTurnHandled(resumable)
            this.remoteStops.clear(task, resumable.hostId, resumable.sessionId)
          }
          const sendToken = this.resetRemoteRuntimeForSend(resumable.id)
          void this.deliverRemoteRoundMessage(
            task.id,
            resumable.id,
            resumable.hostId,
            resumable.sessionId,
            message,
            { sendToken },
          )
        } else {
          void this.message(resumable.sessionId, message)
        }
      }
    } else if (round?.stuck) {
      const { reason, detail } = round.stuck
      const outsideText =
        reason === 'paths_outside'
          ? `This step changed files outside its allowed_paths:\n${detail ?? ''}\n\nUndo those changes before you report the step again; Kettu checks the files once more.`
          : null
      round.stuck = null
      delete round.awaitingUser
      round.retryNote = text
      this.resumedFromStuck.delete(round.id)
      this.interruptedRemoteOnBoot.delete(round.id)
      this.resolveRoundFailedInbox(round, 'Retried', 'Step retried')
      if (reason === 'send_back_limit') {
        const step = stepOf(task.workflow, stepId)!
        const key = arrowKey(step.id, round.outcome)
        task.extra[key] = (task.extra[key] ?? 0) + 1
        const outcome = outcomeOf(step, round.outcome ?? '')!
        const needed = this.picksNeeded(task, round, outcome)
        if (needed.length > 0) {
          resumeStuckRoundState(round, 'picking', this.now())
          round.picks = { needed, made: [], refusals: 0 }
          if (round.sessionId) void this.message(round.sessionId, reminderPrompt(true))
        } else await this.afterReport(task, round)
      } else if (
        (reason === 'no_report' ||
          reason === 'no_pick' ||
          reason === 'picks_refused' ||
          reason === 'paths_outside') &&
        canResumeStuckRoundInSession(round, (id) => this.deps.sessions.has(id))
      ) {
        resumeStuckRoundState(round, round.picks ? 'picking' : 'working', this.now())
        round.reminded = false
        if (round.picks) round.picks.refusals = 0
        const interactive = round.state === 'working' && isInteractiveStep(task, round.stepId)
        if (round.hostId && round.sessionId) {
          const step = stepOf(task.workflow, stepId)!
          const message = [
            text,
            outsideText,
            interactive ? structuredCarryOnPrompt(true) : remoteReminderPrompt(step, []),
          ]
            .filter(Boolean)
            .join('\n\n')
          const sendToken = this.resetRemoteRuntimeForSend(round.id)
          void this.deliverRemoteRoundMessage(
            task.id,
            round.id,
            round.hostId,
            round.sessionId,
            message,
            { sendToken },
          )
        } else if (round.structuredReport) {
          const step = stepOf(task.workflow, stepId)!
          const message = [
            text,
            outsideText,
            interactive ? structuredCarryOnPrompt(true) : remoteReminderPrompt(step, []),
          ]
            .filter(Boolean)
            .join('\n\n')
          if (round.sessionId) void this.message(round.sessionId, message)
        } else {
          const message = [
            text,
            outsideText,
            interactive ? carryOnPrompt(false, true) : reminderPrompt(round.state === 'picking'),
          ]
            .filter(Boolean)
            .join('\n\n')
          if (round.sessionId) void this.message(round.sessionId, message)
        }
      } else {
        // Its session failed or is gone: retry while enforcing any locked Auto candidate pool.
        round.state = 'stopped'
        round.endedAt ??= this.now()
        if (round.sessionId && !round.hostId && reason !== 'merge_failed') {
          this.deleteBySessionIfMatch(round.sessionId, task.id, round.id)
          this.deps.sessions.withdrawPending(round.sessionId)
        }
        const step = stepOf(task.workflow, stepId)
        const pool = step !== undefined && !round.hostId ? this.poolFor(task, step) : null
        let retryBy = round.by ? { ...round.by } : null
        let retryReason = round.reason
        if (pool !== null && step && retryBy) {
          const agents = this.deps.agents()
          const prevAgent = agents.find((a) => a.id === retryBy!.agentId)
          const concrete = resolveConcretePick(retryBy, this.inheritedPick(task), prevAgent)
          const now = this.now()
          const isExplicitPin =
            round.pickedBy.kind === 'task_pin' || round.pickedBy.kind === 'workflow_pin'
          const currentValid =
            (isExplicitPin || !collidesWithReviewed(task, step, concrete, agents)) &&
            isPoolPickUsable({
              agent: prevAgent,
              concrete,
              step,
              pool,
              allowed:
                isExplicitPin ||
                (prevAgent !== undefined &&
                  this.deps.library.autoPick(prevAgent.id, prevAgent.apiKey).allowed),
              now,
              ignorePlanLimits: task.ignorePlanLimits === true,
            })
          if (currentValid) {
            retryBy = concrete
          } else {
            const picked =
              reason === 'merge_failed'
                ? { blocked: null }
                : this.pickFromAutoPool(
                    task,
                    step,
                    agents,
                    pool,
                    { kind: 'previous', roundId: round.id },
                    concrete,
                    'Retried with another candidate in the Auto pool',
                  )
            if ('blocked' in picked) {
              const arrivals = [...new Set([round.lane, ...(round.merge?.lanes ?? [])])]
              task.waiting.push({
                stepId,
                since: now,
                arrivals,
                sentBack: round.sentBack,
                retryNote: text,
                blocked: picked.blocked,
                picker: null,
              })
              this.advance(task)
              this.save(task)
              this.syncRemoteEvents()
              this.pump()
              return this.view(task)
            }
            retryBy = picked.by
            retryReason = picked.reason
          }
        }
        const sameTarget = retryBy !== null && samePick(round.by, retryBy)
        const sessionId =
          sameTarget && !round.hostId && round.sessionId && this.deps.sessions.has(round.sessionId)
            ? round.sessionId
            : null
        const cloned = structuredClone(round)
        delete cloned.awaitingUser
        delete cloned.heldByUser
        delete cloned.resumedAt
        task.rounds.push({
          ...cloned,
          id: this.roundId(task),
          n: round.n + 1,
          state: 'queued',
          by: retryBy,
          reason: retryReason,
          pickedBy: { kind: 'previous', roundId: round.id },
          sessionId: reason === 'merge_failed' ? sessionId : null,
          queuedAt: this.now(),
          startedAt: null,
          endedAt: null,
          outcome: null,
          note: null,
          document: null,
          stuck: null,
          asking: false,
          reminded: false,
          turned: false,
          picks: null,
          retryNote: text,
        })
      }
    } else {
      const waiting = task.waiting.find((w) => w.stepId === stepId)
      if (!waiting) throw new HostError('conflict', t('tasks.nothingToRetry'))
      if (
        waiting.blocked?.kind === 'host_offline' ||
        waiting.blocked?.kind === 'host_unknown' ||
        waiting.blocked?.kind === 'project_unknown'
      ) {
        await this.refreshRemoteTargets(true)
      }
      unblockWaiting(waiting)
      if (text) waiting.retryNote = text
      this.advance(task)
    }
    this.save(task)
    this.syncRemoteEvents()
    this.pump()
    return this.view(task)
  }

  cancel(taskId: string): Promise<TaskView> {
    return this.locked(() => {
      const task = this.task(taskId)
      if (task.status !== 'running') return this.view(task)
      const now = this.now()
      for (const round of task.rounds) {
        delete round.pausedByCircuitBreaker
        if (LIVE.has(round.state)) this.stopRound(task, round)
      }
      task.waiting = []
      task.ending = null
      settleTrippedBreakerPause(task, now)
      for (const lane of task.lanes) {
        if (lane.id !== MAIN && lane.state === 'open') lane.state = 'abandoned'
      }
      task.status = 'cancelled'
      task.endedAt = now
      task.unread = false
      delete task.manualUnread
      this.save(task)
      void this.branches.clean(task)
      this.deps.agentInbox?.resolveOpenForTask(task.id, inboxSessionIdsOf(task), {
        label: 'Cancelled',
        outcome: 'Task cancelled',
      })
      this.armBreakerTimer()
      this.syncRemoteEvents()
      this.deliver(task)
      this.pump()
      return this.view(task)
    })
  }

  delete(taskId: string): Promise<void> {
    return this.locked(async () => {
      const task = this.task(taskId)
      if (task.status === 'running') throw new HostError('conflict', t('tasks.stillRunning'))
      this.tasks.delete(taskId)
      const localSessions = new Set<string>()
      for (const round of task.rounds) {
        this.interruptedRemoteOnBoot.delete(round.id)
        this.remoteRuntime.delete(round.id)
        this.clearRoundUserTracking(round.id)
        this.pendingDispatch.delete(round.id)
        this.deliveredDispatch.delete(round.id)
        this.stepTitleInFlight.delete(round.id)
        if (!round.sessionId) continue
        if (round.hostId) {
          // 遵守绝不远程删除历史会话的约束，仅清理本机内存索引。
          this.byRemoteSession.delete(remoteSessionKey(round.hostId, round.sessionId))
        } else {
          localSessions.add(round.sessionId)
        }
      }
      for (const sessionId of localSessions) {
        this.bySession.delete(sessionId)
        await this.deps.sessions.delete(sessionId).catch((error: unknown) => {
          this.deps.log('warn', `Could not delete a step's session: ${(error as Error).message}`)
        })
      }
      this.deps.agentInbox?.removeForTask?.(taskId)
      const pendingSave = this.pendingSaves.get(taskId)
      if (pendingSave) await pendingSave
      await this.deps.store.remove(taskId)
      this.deps.events.removed(taskId)
      this.syncRemoteEvents()
    })
  }

  /** A note for the running steps and every later one; it moves nothing. */
  note(taskId: string, text: string): Promise<TaskView> {
    return this.locked(() => {
      const task = this.task(taskId)
      const clean = text.trim()
      if (!clean) throw invalidParams(t('tasks.noteEmpty'))
      this.dropUnreadMark(task)
      task.notes = [...task.notes, { at: this.now(), text: clean }].slice(-MAX_TASK_NOTES)
      for (const round of task.rounds) {
        if (
          ((WORKING.has(round.state) && !round.heldByUser) || this.pendingDispatch.has(round.id)) &&
          round.sessionId
        ) {
          if (round.hostId) {
            void this.deliverRemoteRoundMessage(
              task.id,
              round.id,
              round.hostId,
              round.sessionId,
              notePrompt(clean),
              { onlyOnNotFound: true },
            )
          } else {
            void this.message(round.sessionId, notePrompt(clean))
          }
        }
      }
      this.save(task)
      return this.view(task)
    })
  }

  /** Who does a step for this task only; a step that waits for someone starts with them. */
  pinStep(taskId: string, stepId: string, pick: StepPick | null): Promise<TaskView> {
    return this.locked(async () => {
      const task = this.task(taskId)
      if (!canPinStep(task, stepId)) throw new HostError('conflict', t('tasks.cannotPin'))
      const hadTaskPin = Boolean(task.pins[stepId])
      const hasWorkflowPin = Boolean(this.deps.library.pins(task.workflowId)[stepId])
      if (pick) {
        task.pins[stepId] = { ...pick }
        if (task.ignoredWorkflowPins?.includes(stepId)) {
          task.ignoredWorkflowPins = task.ignoredWorkflowPins.filter((id) => id !== stepId)
          if (task.ignoredWorkflowPins.length === 0) delete task.ignoredWorkflowPins
        }
      } else {
        delete task.pins[stepId]
        // Clearing back to Auto when a workflow-level pin exists suppresses that workflow pin for this task.
        if (hasWorkflowPin && !hadTaskPin) {
          const next = new Set(task.ignoredWorkflowPins ?? [])
          next.add(stepId)
          task.ignoredWorkflowPins = [...next]
        }
      }
      const step = stepOf(task.workflow, stepId)
      if (step && this.isRemoteStep(task, step)) {
        await this.refreshRemoteTargets()
      }
      const resolvedPin = pick
        ? resolveStepPick(
            pick,
            this.inheritedPick(task),
            this.deps.agents().find((a) => a.id === pick.agentId),
          )
        : null
      if (task.status === 'running' && resolvedPin) {
        const held = task.rounds.find((r) => r.stepId === stepId && heldWorking(r))
        const userHeld = task.rounds.findLast((r) => r.stepId === stepId && isUserHeldRound(r))
        const stuck = task.rounds.findLast((r) => r.stepId === stepId && r.state === 'stuck')
        const takeover =
          held && !samePick(held.by, resolvedPin)
            ? held
            : userHeld && !samePick(userHeld.by, resolvedPin)
              ? userHeld
              : canTakeOverStuckRound(stuck, resolvedPin)
                ? stuck
                : undefined
        if (takeover) {
          this.stopRound(task, takeover)
          // 清理旧轮次曾为下游写入的预选与 picker 绑定，避免孤儿引用残留在任务状态中。
          for (const [aheadStepId, ahead] of Object.entries(task.ahead)) {
            if (ahead.roundId === takeover.id) delete task.ahead[aheadStepId]
          }
          for (const w of task.waiting) {
            if (w.picker === takeover.id) w.picker = null
          }
          const arrivals = [...new Set([takeover.lane, ...(takeover.merge?.lanes ?? [])])]
          const existing = task.waiting.find((w) => w.stepId === stepId)
          if (existing) {
            for (const lane of arrivals) {
              if (!existing.arrivals.includes(lane)) existing.arrivals.push(lane)
            }
            existing.sentBack = takeover.sentBack
            existing.retryNote = takeover.retryNote
            unblockWaiting(existing)
            existing.picker = null
          } else {
            task.waiting.push({
              stepId,
              since: this.now(),
              arrivals,
              sentBack: takeover.sentBack,
              retryNote: takeover.retryNote,
              blocked: null,
              picker: null,
            })
          }
        }
      }
      const waiting = task.waiting.find((w) => w.stepId === stepId)
      if (waiting) unblockWaiting(waiting)
      this.advance(task)
      this.save(task)
      this.syncRemoteEvents()
      this.pump()
      return this.view(task)
    })
  }

  /** Whether a task that has not ended was started from the session or runs a step in it. */
  hasOpenTaskOf(sessionId: string): boolean {
    for (const task of this.tasks.values()) {
      if (task.status !== 'running' || task.archivedAt !== null) continue
      if (task.from?.sessionId === sessionId) return true
      if (task.rounds.some((round) => round.sessionId === sessionId && !round.hostId)) return true
    }
    return false
  }

  /** 判断某本地会话是否正处于运行中的工作流步骤（供 SessionManager 阻止 idle in view 误释放）。 */
  isActiveStepSession(sessionId: string): boolean {
    const found = this.roundOfSession(sessionId)
    return Boolean(
      found &&
      found.task.status === 'running' &&
      found.task.circuitBreaker?.tripped == null &&
      !found.round.pausedByCircuitBreaker &&
      !found.round.heldByUser &&
      WORKING.has(found.round.state),
    )
  }

  /** 一键逃生门（KR-P4SZS2）：强清失效/阻塞的待答标志与挂起请求，唤醒步骤继续交件。 */
  clearAsking(taskId: string, roundId: string): Promise<TaskView> {
    return this.locked(() => {
      const { task, round } = this.mustRound(taskId, roundId)
      if (task.status !== 'running') throw new HostError('conflict', t('tasks.ended'))
      if (round.sessionId && !round.hostId) {
        this.deps.sessions.withdrawPending(round.sessionId)
      }
      round.asking = false
      delete round.awaitingUser
      delete round.heldByUser
      this.clearRoundUserTracking(round.id)
      if (WORKING.has(round.state) && round.sessionId) {
        const interactive = round.state === 'working' && isInteractiveStep(task, round.stepId)
        const carryOn = round.structuredReport
          ? structuredCarryOnPrompt(interactive)
          : carryOnPrompt(round.state === 'picking', interactive)
        const msg = takeAnswer(round) ? `${UNANSWERED}\n\n${carryOn}` : carryOn
        if (round.hostId) {
          recordRemoteUserTurnHandled(round)
          const sendToken = this.resetRemoteRuntimeForSend(round.id)
          void this.deliverRemoteRoundMessage(
            task.id,
            round.id,
            round.hostId,
            round.sessionId,
            msg,
            { sendToken },
          )
        } else {
          void this.message(round.sessionId, msg)
        }
      }
      this.save(task)
      this.pump()
      return this.view(task)
    })
  }

  /** 一键逃生门（KR-N4KHC3）：针对失步/异常停止/卡死的轮次，原地重开新轮次恢复执行。 */
  reopenRound(taskId: string, roundId: string, note: string | null): Promise<TaskView> {
    return this.locked(async () => {
      const { task, round } = this.mustRound(taskId, roundId)
      if (task.status !== 'running') throw new HostError('conflict', t('tasks.ended'))
      const text = note?.trim() || null
      if (round.state === 'stuck') {
        return this.retryUnlocked(taskId, round.stepId, text)
      }
      if (round.state === 'working' || round.state === 'picking') {
        round.asking = false
        round.limited = null
        round.reminded = false
        delete round.awaitingUser
        delete round.heldByUser
        this.clearRoundUserTracking(round.id)
        if (round.sessionId) {
          const interactive = round.state === 'working' && isInteractiveStep(task, round.stepId)
          const msg = [
            takeAnswer(round) && !text ? UNANSWERED : text,
            round.structuredReport
              ? structuredCarryOnPrompt(interactive)
              : carryOnPrompt(round.state === 'picking', interactive),
          ]
            .filter(Boolean)
            .join('\n\n')
          if (round.hostId) {
            recordRemoteUserTurnHandled(round)
            const sendToken = this.resetRemoteRuntimeForSend(round.id)
            void this.deliverRemoteRoundMessage(
              task.id,
              round.id,
              round.hostId,
              round.sessionId,
              msg,
              { sendToken },
            )
          } else {
            void this.message(round.sessionId, msg)
          }
        }
        this.save(task)
        this.pump()
        return this.view(task)
      }
      // 已 stopped/done 但任务仍在运行且该步需重跑：停止该步下游并原车道重排一轮。
      const arrivals: string[] = [round.lane]
      for (const mergeLane of round.merge?.lanes ?? []) {
        if (
          task.lanes.some((l) => l.id === mergeLane && (l.id === MAIN || l.state === 'open')) &&
          !arrivals.includes(mergeLane)
        ) {
          arrivals.push(mergeLane)
        }
      }
      this.stopFrom(task, round.stepId, round.id, arrivals)
      putBack(task, round.stepId)
      round.state = 'stopped'
      round.endedAt ??= this.now()
      this.leaveWorking(round)
      task.waiting.push({
        stepId: round.stepId,
        since: this.now(),
        arrivals,
        sentBack: round.sentBack,
        retryNote: text,
        blocked: null,
        picker: null,
      })
      this.advance(task)
      this.save(task)
      this.syncRemoteEvents()
      this.pump()
      return this.view(task)
    })
  }

  /** 一键逃生门：远端主机离线或未知时，将该步覆写回本机立即调度执行。 */
  runLocal(taskId: string, stepId: string): Promise<TaskView> {
    return this.locked(() => {
      const task = this.task(taskId)
      if (task.status !== 'running') throw new HostError('conflict', t('tasks.ended'))
      const step = stepOf(task.workflow, stepId)
      if (!step) throw notFound(t('tasks.notFound'))
      const existing = task.pins[stepId] ?? this.deps.library.pins(task.workflowId)[stepId]
      const pool = effectiveAutoPool(task)
      const fallback =
        pool !== null && (this.isAutoModeTask(task) || step.role !== undefined)
          ? (this.selectCandidateFromPool(
              pool,
              step,
              this.deps.agents(),
              this.now(),
              task.ignorePlanLimits === true,
              this.inheritedPick(task),
            ) ?? this.inheritedPick(task))
          : this.inheritedPick(task)
      task.pins[stepId] = {
        agentId: existing?.agentId ?? fallback.agentId,
        model: existing?.model ?? fallback.model,
        effort: existing?.effort ?? fallback.effort,
        host: null,
        project: null,
      }
      const stuck = task.rounds.findLast((r) => r.stepId === stepId && r.state === 'stuck')
      if (stuck) {
        this.stopRound(task, stuck)
        task.waiting.push({
          stepId,
          since: this.now(),
          arrivals: [stuck.lane],
          sentBack: stuck.sentBack,
          retryNote: stuck.retryNote,
          blocked: null,
          picker: null,
        })
      }
      const waiting = task.waiting.find((w) => w.stepId === stepId)
      if (waiting) unblockWaiting(waiting)
      this.advance(task)
      this.save(task)
      this.syncRemoteEvents()
      this.pump()
      return this.view(task)
    })
  }

  /** 一键逃生门：退回次数达到上限时追加 +1 轮上限并继续推进。 */
  extendSendBackLimit(taskId: string, stepId: string): Promise<TaskView> {
    return this.retry(taskId, stepId, null)
  }

  /**
   * Resumes a task paused by its global circuit breaker (`max_rounds` or `max_duration`),
   * granting additional rounds/minutes (or removing the tripped cap) and safely waking paused work.
   */
  extendCircuitBreaker(
    taskId: string,
    options: {
      addRounds?: number
      addDurationMinutes?: number
      unlimited?: boolean
      note?: string | null
    } = {},
  ): Promise<TaskView> {
    return this.locked(() => {
      const task = this.task(taskId)
      if (task.status !== 'running') throw new HostError('conflict', t('tasks.ended'))
      const cb = task.circuitBreaker
      if (!cb?.tripped) throw new HostError('conflict', t('tasks.notPausedByBreaker'))
      const now = this.now()
      const tripped = cb.tripped
      settleTrippedBreakerPause(task, now)
      const text = options.note?.trim() || null
      extendTrippedBreakerCaps(task, tripped.kind, options, now)

      // Resume rounds that were gracefully paused in-flight when the circuit breaker tripped.
      for (const round of task.rounds) {
        if (!round.pausedByCircuitBreaker) continue
        delete round.pausedByCircuitBreaker
        if (text) {
          round.retryNote = text
          // The note is the user's answer, as a reply in the step's session is.
          takeAnswer(round)
        } else if (round.question) {
          // It may have been answered there meanwhile, and the step reported since.
          if (round.hostId) void this.reconcileRemoteRound(task.id, round.id)
          continue
        }
        if (round.state === 'working' || round.state === 'picking') {
          if (round.sessionId) {
            const interactive = round.state === 'working' && isInteractiveStep(task, round.stepId)
            const message = [
              text,
              round.structuredReport
                ? structuredCarryOnPrompt(interactive)
                : carryOnPrompt(round.state === 'picking', interactive),
            ]
              .filter(Boolean)
              .join('\n\n')
            if (round.hostId) {
              this.remoteStops.clear(task, round.hostId, round.sessionId)
              const sendToken = this.resetRemoteRuntimeForSend(round.id)
              void this.deliverRemoteRoundMessage(
                task.id,
                round.id,
                round.hostId,
                round.sessionId,
                message,
                { sendToken },
              )
            } else if (this.deps.sessions.has(round.sessionId)) {
              void this.message(round.sessionId, message)
            } else {
              this.bySession.delete(round.sessionId)
              round.sessionId = null
              this.stick(round, 'session_gone', null)
            }
          } else {
            round.state = 'queued'
          }
        }
      }
      if (text) {
        for (const waiting of task.waiting) {
          if (!waiting.retryNote) waiting.retryNote = text
        }
      }

      this.advance(task)
      this.save(task)
      this.armBreakerTimer()
      this.syncRemoteEvents()
      this.pump()
      return this.view(task)
    })
  }

  /**
   * 为本次工作流标记跳过本地套餐限额预检，并立即解除当前所有受限额阻塞的等待步骤与限额暂停轮次，
   * 方便账号有额外积分/余额的用户在启动等待态与步骤继续等待态直接放行执行。
   */
  ignorePlanLimits(
    taskId: string,
    stepId: string | null = null,
    note: string | null = null,
  ): Promise<TaskView> {
    return this.locked(() => {
      const task = this.task(taskId)
      if (task.status !== 'running') throw new HostError('conflict', t('tasks.ended'))
      if (stepId !== null && !stepOf(task.workflow, stepId)) {
        throw notFound(t('tasks.notFound'))
      }
      const text = note?.trim() || null
      task.ignorePlanLimits = true

      // 唤醒当前任务中所有因套餐限额暂停的活跃轮次（附带说明仅传递给触发该操作的步骤）。
      for (const round of task.rounds) {
        if (!WORKING.has(round.state) || !round.limited) continue
        const stepNote = stepId === null || round.stepId === stepId ? text : null
        round.limited = null
        delete round.awaitingUser
        if (stepNote) round.retryNote = stepNote
        this.pausedByQuestion.delete(round.id)
        this.resumedFromStuck.delete(round.id)
        const interactive = round.state === 'working' && isInteractiveStep(task, round.stepId)
        const message = [
          stepNote,
          round.structuredReport
            ? structuredCarryOnPrompt(interactive)
            : carryOnPrompt(round.state === 'picking', interactive),
        ]
          .filter(Boolean)
          .join('\n\n')
        if (round.sessionId) {
          if (round.hostId) {
            const sendToken = this.resetRemoteRuntimeForSend(round.id)
            void this.deliverRemoteRoundMessage(
              task.id,
              round.id,
              round.hostId,
              round.sessionId,
              message,
              { sendToken },
            )
          } else {
            void this.message(round.sessionId, message)
          }
        }
      }

      // Clear waiting steps blocked by local plan limits (including pool candidates held only by limits).
      for (const waiting of task.waiting) {
        const blockedByLimit =
          waiting.blocked?.kind === 'limit' ||
          (waiting.blocked?.kind === 'pool_unavailable' &&
            waiting.blocked.issues.some((issue) => issue.why === 'limit'))
        if (!blockedByLimit) continue
        unblockWaiting(waiting)
        if (text && (stepId === null || waiting.stepId === stepId)) {
          waiting.retryNote = text
        }
      }

      this.advance(task)
      this.save(task)
      this.syncRemoteEvents()
      this.pump()
      return this.view(task)
    })
  }

  /**
   * Adjusts a running task's effective Auto candidate pool (without mutating global Settings) and
   * immediately re-evaluates any waiting steps held by pool unavailability or conflicts.
   */
  setAutoPool(taskId: string, pool: AutoModelCandidate[] | null): Promise<TaskView> {
    return this.locked(() => {
      const task = this.task(taskId)
      if (task.status !== 'running') throw new HostError('conflict', t('tasks.ended'))
      const normalized = pool === null ? null : (normalizeAutoModelPool(pool) ?? [])
      task.autoPool = normalized
      task.autoPoolSource = 'override'
      if (task.stepModel?.mode === 'auto') {
        task.stepModel = { mode: 'auto', pool: normalized, poolSource: 'override' }
      }
      if (normalized !== null) {
        for (const [aheadStepId, ahead] of Object.entries(task.ahead)) {
          if (!isInAutoModelPool(normalized, ahead.by.agentId, ahead.by.model)) {
            delete task.ahead[aheadStepId]
          }
        }
      }
      for (const waiting of task.waiting) {
        if (
          waiting.blocked?.kind === 'pool_unavailable' ||
          waiting.blocked?.kind === 'pool_conflict' ||
          waiting.blocked?.kind === 'no_agent' ||
          waiting.blocked?.kind === 'no_picker'
        ) {
          unblockWaiting(waiting)
        }
      }
      this.advance(task)
      this.save(task)
      this.syncRemoteEvents()
      this.pump()
      return this.view(task)
    })
  }

  /** Explicitly approves sharing a reviewed model on `stepId` when a locked pool has no distinct candidate. */
  allowSharedReview(taskId: string, stepId: string): Promise<TaskView> {
    return this.locked(() => {
      const task = this.task(taskId)
      if (task.status !== 'running') throw new HostError('conflict', t('tasks.ended'))
      if (!stepOf(task.workflow, stepId)) throw notFound(t('tasks.noStep'))
      const next = new Set(task.allowSharedReviewSteps ?? [])
      next.add(stepId)
      task.allowSharedReviewSteps = [...next]
      const waiting = task.waiting.find((w) => w.stepId === stepId)
      if (waiting) unblockWaiting(waiting)
      this.advance(task)
      this.save(task)
      this.syncRemoteEvents()
      this.pump()
      return this.view(task)
    })
  }

  /** Whether an automatic plan-limit account handoff to `(agentId, model)` stays inside the task's policy. */
  allowsAutoFallback(sessionId: string, agentId: AgentId, model: string): boolean {
    const found = this.roundOfSession(sessionId)
    if (!found) return true
    const step = stepOf(found.task.workflow, found.round.stepId)
    if (!step) return true
    return allowsAutoFallbackTarget({
      task: found.task,
      step,
      autoModeTask: this.isAutoModeTask(found.task),
      agentId,
      model,
      agents: this.deps.agents(),
      allowed: (a) => this.deps.library.autoPick(a.id, a.apiKey).allowed,
    })
  }

  update(
    taskId: string,
    change: {
      title?: string
      pinned?: boolean
      pinScope?: SessionPinScope
      archived?: boolean
      unread?: boolean
      permissionMode?: WorkflowPermissionMode
    },
  ): Promise<TaskView> {
    return this.locked(() => {
      const task = this.task(taskId)
      if (change.title !== undefined && change.title.trim()) {
        task.title = cutText(change.title.trim(), 120)
        task.titleManuallySet = true
        this.propagateTaskTitle(task)
      }
      applyTaskPinAndArchive(task, change, this.now())
      if (change.unread === true) {
        task.unread = true
        task.manualUnread = true
      } else if (change.unread === false) {
        task.unread = false
        delete task.manualUnread
      }
      if (change.permissionMode !== undefined) {
        task.permission = explicitTaskPermission({ permissionMode: change.permissionMode })
      }
      const touchUpdatedAt =
        (change.archived === undefined && change.pinned === undefined) ||
        change.title !== undefined ||
        change.permissionMode !== undefined
      this.save(task, { touchUpdatedAt })
      if (change.archived === true) {
        this.deps.agentInbox?.resolveOpenForTask(task.id, inboxSessionIdsOf(task), {
          label: AGENT_INBOX_ARCHIVED_LABEL,
          outcome: 'Task archived',
        })
      }
      return this.view(task)
    })
  }

  /** Writing in a task takes back the user's own unread mark, as opening it does. */
  private dropUnreadMark(task: TaskRecord): void {
    if (!task.manualUnread) return
    delete task.manualUnread
    task.unread = false
  }

  /** Propagates a task's updated title to all of its local step sessions. */
  private propagateTaskTitle(task: TaskRecord): void {
    const seen = new Set<string>()
    for (const round of task.rounds) {
      if (!round.sessionId || round.hostId || seen.has(round.sessionId)) continue
      seen.add(round.sessionId)
      this.deps.sessions.updateTaskMeta?.(round.sessionId, { taskTitle: task.title })
    }
  }

  /** Asynchronously generates a crisp task title for directly-launched tasks (unless manually renamed). */
  private async generateTaskTitle(
    taskId: string,
    text: string,
    language?: string,
    preferred?: { agentId: AgentId; model?: string | null },
  ): Promise<void> {
    try {
      const generated = await this.deps.titleTask(null, text, language, preferred)
      const clean = cutText(generated?.trim() ?? '', 120)
      if (!clean || this.closed) return
      await this.locked(() => {
        const task = this.tasks.get(taskId)
        if (!task || task.titleManuallySet) return
        if (task.title === clean) return
        task.title = clean
        this.propagateTaskTitle(task)
        this.save(task, { touchUpdatedAt: false })
      })
    } catch {
      // Best-effort background titling; keep the initial first-line placeholder on failure.
    }
  }

  /**
   * Generates or fills a concise dynamic title suffix for a workflow step round (never modifying
   * the system-locked step prefix and never overwriting a user-locked rename).
   */
  private maybeGenerateStepTitle(
    task: TaskRecord,
    round: RoundRecord,
    summaryText: string,
    options?: { directTitle?: string | null },
  ): void {
    if (round.titleLocked || this.closed) return
    const summary = summaryText.trim()
    if (!summary) return
    const fallback = cutText(options?.directTitle?.trim() ?? '', 60) || null
    if (!this.deps.titleStep) {
      if (fallback && !round.generatedTitle) {
        round.generatedTitle = fallback
        if (round.sessionId && !round.hostId) {
          this.deps.sessions.updateTaskMeta?.(round.sessionId, { generatedTitle: fallback })
        }
      }
      return
    }
    if (round.generatedTitle || this.stepTitleInFlight.has(round.id)) return
    if (fallback) {
      round.generatedTitle = fallback
      if (round.sessionId && !round.hostId) {
        this.deps.sessions.updateTaskMeta?.(round.sessionId, { generatedTitle: fallback })
      }
    }
    const taskId = task.id
    const roundId = round.id
    const step = stepOf(task.workflow, round.stepId)
    this.stepTitleInFlight.add(roundId)
    void this.deps
      .titleStep({
        sessionId: round.hostId ? null : round.sessionId,
        agentId: round.by?.agentId ?? task.first.agentId,
        model: round.by?.model ?? null,
        stepName: step?.name ?? round.stepId,
        summary: summary.slice(0, 1200),
        ...(task.language ? { language: task.language } : {}),
      })
      .then((generated) => {
        const rawClean =
          cutText(generated?.replace(/^\[[^\]]{1,40}\]\s*/, '').trim() ?? '', 60) || null
        const clean = rawClean && !isWorkflowStepSystemPromptTitle(rawClean) ? rawClean : null
        if (!clean || this.closed) return
        return this.locked(() => {
          const found = this.roundOf(taskId, roundId)
          if (!found || found.round.titleLocked) return
          found.round.generatedTitle = clean
          if (found.round.sessionId && !found.round.hostId) {
            this.deps.sessions.updateTaskMeta?.(found.round.sessionId, { generatedTitle: clean })
          }
          this.save(found.task, { touchUpdatedAt: false })
        })
      })
      .catch(() => {})
      .finally(() => {
        this.stepTitleInFlight.delete(roundId)
      })
  }

  /** The tasks with a step that starts here and has no session to show for it yet. */
  startingTasks(): { id: string; title: string }[] {
    return [...this.tasks.values()]
      .filter((task) => task.rounds.some((round) => round.state === 'starting' && !round.hostId))
      .map(({ id, title }) => ({ id, title }))
  }

  /** The user changed how many step sessions may work at once. */
  limitChanged(): void {
    void this.locked(() => this.pump())
  }

  /** Plan limits, agents or the host's tools changed: steps held by them may start now. */
  recheck(): void {
    if (this.closed) return
    void this.reconcileAbandonedRounds()
    void this.locked(() => {
      if (this.closed) return
      for (const task of this.tasks.values()) {
        if (task.status !== 'running') continue
        if (!task.waiting.some((w) => !w.heldAtStart && w.blocked && w.blocked.kind !== 'picking'))
          continue
        this.advance(task)
        this.save(task)
      }
      this.pump()
    })
  }

  // Helpers.

  /** Resolves effective step permission: pin override > task/agent-default base narrowed by step ceiling. */
  private async stepPermissionOf(
    task: TaskRecord,
    stepId: string,
    targetAgentId?: AgentId,
    useLocalDefault = true,
  ): Promise<TaskPermissionPolicy | null> {
    const taskPin = task.pins[stepId]
    const wfPin = this.deps.library.pins(task.workflowId)[stepId]
    const override =
      taskPin?.permissionMode !== undefined
        ? taskPin.permissionMode
        : (wfPin?.permissionMode ?? null)
    const taskPolicy = task.permission ?? null
    const fallback =
      override === null &&
      useLocalDefault &&
      targetAgentId &&
      needsStepDefaultPermissionFallback(taskPolicy, targetAgentId)
        ? ((await this.deps.defaultPermission?.(targetAgentId)) ?? null)
        : null
    const cap = stepOf(task.workflow, stepId)?.permission
    const stepCap = cap
      ? { level: stepPermissionCapMode(cap), ...(cap === 'read-only' ? { readOnly: true } : {}) }
      : null
    return resolveStepEffectivePermission(taskPolicy, override, fallback, stepCap)
  }

  private async factsFor(task: TaskRecord, stepIds: string[]): Promise<PickFacts> {
    const steps = stepIds.map((id) => stepOf(task.workflow, id)!).filter(Boolean)
    const roles = new Map<string, RoleHint>()
    for (const ref of new Set(steps.flatMap((step) => (step.role ? [step.role] : [])))) {
      const hint = await this.deps.roleHint?.(ref)
      if (hint) roles.set(ref, hint)
    }
    return factsFor(
      task,
      steps,
      this.deps.agents(),
      (agent) => this.deps.library.autoPick(agent.id, agent.apiKey).allowed,
      (stepId) => historyOf(this.tasks.values(), task.workflowId, stepId),
      roles,
      this.inheritedPick(task),
      effectiveAutoPool(task),
    )
  }

  private roundOf(
    taskId: string,
    roundId: string,
  ): { task: TaskRecord; round: RoundRecord } | null {
    const task = this.tasks.get(taskId)
    const round = task?.rounds.find((r) => r.id === roundId)
    return task && round ? { task, round } : null
  }

  private mustRound(taskId: string, roundId: string): { task: TaskRecord; round: RoundRecord } {
    const found = this.roundOf(taskId, roundId)
    if (!found) throw notFound(t('tasks.noStep'))
    return found
  }

  private roundOfSession(sessionId: string): { task: TaskRecord; round: RoundRecord } | null {
    const ref = this.bySession.get(sessionId)
    if (!ref) return null
    const found = this.roundOf(ref.taskId, ref.roundId)
    if (!found) return null
    // A session resumed by a later round of its step answers for that round.
    const latest = found.task.rounds.findLast((r) => r.sessionId === sessionId)
    return latest ? { task: found.task, round: latest } : found
  }

  private async resumeLocalRound(
    taskId: string,
    roundId: string,
    sessionId: string,
    text: string,
  ): Promise<void> {
    try {
      await this.deps.sessions.send(sessionId, text)
    } catch (error) {
      await this.messageFailed(sessionId, error, () => {
        const found = this.roundOf(taskId, roundId)
        return found !== null && this.roundOfSession(sessionId)?.round === found.round
      })
    }
  }

  private async message(sessionId: string, text: string, due?: () => boolean): Promise<void> {
    try {
      await this.deps.sessions.send(sessionId, text, due)
    } catch (error) {
      await this.messageFailed(sessionId, error, due)
    }
  }

  /** Sticks a step when messaging its session is rejected permanently, ignoring transient busy states. */
  private async messageFailed(
    sessionId: string,
    error: unknown,
    due?: () => boolean,
  ): Promise<void> {
    const message = error instanceof Error ? error.message : String(error)
    this.deps.log('warn', `Could not message a step's session: ${message}`)
    if (isTransientBusyError(error)) return
    await this.locked(() => {
      if (this.closed || (due && !due())) return
      const found = this.roundOfSession(sessionId)
      if (!found || found.task.status !== 'running') return
      const { task, round } = found
      if (task.circuitBreaker?.tripped || round.pausedByCircuitBreaker) return
      if (round.state !== 'working' && round.state !== 'picking') return
      if (error instanceof HostError && error.code === 'not_found') {
        this.bySession.delete(sessionId)
        round.sessionId = null
        this.stick(round, 'session_gone', null)
      } else if (
        error instanceof HostError &&
        (error.data as { archived?: boolean } | undefined)?.archived === true
      ) {
        this.bySession.delete(sessionId)
        this.stick(round, 'session_gone', 'Step session was archived.')
      } else {
        this.stick(round, 'start_failed', message)
      }
      this.save(task)
      this.pump()
    })
  }

  /** Steps held by a used-up limit start again when it resets. */
  private armLimitTimer(): void {
    let soonest: number | null = null
    for (const task of this.tasks.values()) {
      for (const waiting of task.waiting) {
        if (waiting.heldAtStart) continue
        const blocked = waiting.blocked
        if (blocked?.kind === 'limit' && blocked.resetsAt !== null) {
          soonest = soonest === null ? blocked.resetsAt : Math.min(soonest, blocked.resetsAt)
        } else if (blocked?.kind === 'pool_unavailable') {
          for (const issue of blocked.issues) {
            if (issue.why === 'limit' && issue.resetsAt != null) {
              soonest = soonest === null ? issue.resetsAt : Math.min(soonest, issue.resetsAt)
            }
          }
        }
      }
    }
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (soonest === null || this.closed) return
    const delay = Math.min(Math.max(soonest - this.now(), 0) + 5_000, 2 ** 31 - 1)
    this.timer = setTimeout(() => this.recheck(), delay)
    this.timer.unref?.()
  }

  /** The computer slept or woke: stop stale monotonic timers on suspend and re-evaluate on resume. */
  power(state: 'suspend' | 'resume'): void {
    if (this.closed) return
    if (state === 'suspend') {
      if (this.timer) clearTimeout(this.timer)
      this.timer = null
      if (this.breakerTimer) clearTimeout(this.breakerTimer)
      this.breakerTimer = null
      return
    }
    void this.checkCircuitBreakers()
    this.recheck()
  }

  /** Checks and trips the global duration breaker if elapsed active time reached the configured cap. */
  private checkDurationBreaker(task: TaskRecord, now = this.now()): boolean {
    const cb = task.circuitBreaker
    if (!cb || cb.tripped || cb.maxDurationMinutes === null) return false
    if (typeof task.heldSince === 'number') return false
    const elapsedMs = taskActiveElapsedMs(task, now)
    if (elapsedMs < cb.maxDurationMinutes * 60_000) return false
    this.tripCircuitBreaker(task, 'max_duration', now, elapsedMs, cb.maxDurationMinutes)
    return true
  }

  /** Checks and trips the global round breaker before creating another step round. */
  private checkRoundBreaker(task: TaskRecord, now = this.now()): boolean {
    const cb = task.circuitBreaker
    if (!cb || cb.tripped || cb.maxRounds === null) return false
    const counts = countCircuitBreakerRounds(task.rounds)
    if (counts.counted < cb.maxRounds) return false
    this.tripCircuitBreaker(task, 'max_rounds', now, taskActiveElapsedMs(task, now), cb.maxRounds)
    return true
  }

  /** Converges a running task into circuit-breaker pause (`needs_you`) and stops active step turns. */
  private tripCircuitBreaker(
    task: TaskRecord,
    kind: CircuitBreakerKind,
    now: number,
    elapsedMs: number,
    limit: number,
  ): void {
    const counts = recordTrippedBreaker(task, kind, now, elapsedMs, limit)
    if (!counts) return
    for (const round of task.rounds) {
      if (round.state === 'starting' || round.state === 'working' || round.state === 'picking') {
        if (round.heldByUser) continue
        round.pausedByCircuitBreaker = true
        round.reminded = false
        const { question } = round
        this.leaveWorking(round)
        if (question) round.question = question
        this.stopRoundSession(task, round)
      }
    }
    this.deps.log(
      'info',
      `Workflow task ${task.id} tripped circuit breaker (${kind}: rounds=${counts.counted}, effective=${counts.effective}, stopped=${counts.stopped}, elapsedMs=${elapsedMs}, limit=${limit})`,
    )
  }

  /** Evaluates duration circuit breakers across all running tasks (must hold engine lock). */
  private checkCircuitBreakersUnlocked(): boolean {
    const now = this.now()
    let trippedAny = false
    for (const task of this.tasks.values()) {
      if (task.status !== 'running' || task.circuitBreaker?.tripped) continue
      if (this.checkDurationBreaker(task, now)) {
        this.save(task)
        trippedAny = true
      }
    }
    return trippedAny
  }

  /** Timer callback checking whether any running task crossed its global duration limit. */
  checkCircuitBreakers(): Promise<void> {
    if (this.closed) return Promise.resolve()
    return this.locked(() => {
      if (this.closed) return
      const tripped = this.checkCircuitBreakersUnlocked()
      this.armBreakerTimer()
      if (tripped) {
        this.syncRemoteEvents()
        this.pump()
      }
    })
  }

  /** Settles any overdue duration breakers and abandoned local rounds before returning task snapshots. */
  async syncCircuitBreakers(): Promise<void> {
    if (this.closed) return
    await this.reconcileAbandonedRounds()
    if (hasOverdueDurationBreaker(this.tasks.values(), this.now())) {
      await this.checkCircuitBreakers()
    }
  }

  /** Arms a bounded timer for the soonest active global duration deadline across running tasks. */
  private armBreakerTimer(): void {
    if (this.breakerTimer) clearTimeout(this.breakerTimer)
    this.breakerTimer = null
    if (this.closed) return
    const delay = nextBreakerTimerDelay(
      this.tasks.values(),
      this.now(),
      this.deps.breakerTimerMaxStepMs ?? MAX_BREAKER_TIMER_STEP_MS,
    )
    if (delay === null) return
    this.breakerTimer = setTimeout(() => {
      void this.checkCircuitBreakers()
    }, delay)
    this.breakerTimer.unref?.()
  }

  /**
   * Stores the task, tells clients and notifies once each time it starts to need the user. A
   * step's session asking notifies by itself, so that alone does not.
   */
  private save(task: TaskRecord, options: { touchUpdatedAt?: boolean } = {}): void {
    if (this.closed || this.tasks.get(task.id) !== task) return
    const now = this.now()
    if (options.touchUpdatedAt !== false) task.updatedAt = now
    if (syncHeldBreakerPause(task, now)) this.armBreakerTimer()
    const needing = needsOf(task).some((need) => need.kind !== 'asking' || need.question)
    if (needing && !task.needing) {
      task.unread = true
      this.deps.events.attention(summaryOf(task), 'needs-you')
    }
    task.needing = needing
    const write: Promise<void> = this.deps.store.put(task).then(
      () => undefined,
      (error: unknown) => {
        this.deps.log('error', `Could not store task ${task.id}: ${(error as Error).message}`)
      },
    )
    const prev = this.pendingSaves.get(task.id)
    const tracked = prev ? Promise.all([prev, write]).then(() => undefined) : write
    this.pendingSaves.set(task.id, tracked)
    void tracked.finally(() => {
      if (this.pendingSaves.get(task.id) === tracked) this.pendingSaves.delete(task.id)
    })
    this.deps.events.changed(this.view(task))
  }
}
