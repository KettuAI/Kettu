// Kettu's own session and thread model, shared by the agent host and the renderer.
// It never imports ACP types; only the mapper in src/agent-host/acp/ does.

import {
  booleanConfigValue,
  isConfigValue,
  type ConfigOption,
  type PendingConfig,
  type PendingConfigWait,
} from './config-option'
export {
  booleanConfigValue,
  isConfigValue,
  type ConfigOption,
  type PendingConfig,
  type PendingConfigWait,
}
import { isValidUserRefAndQuickReply, type UserQuickReply } from './quick-reply'
import { isAtLimitTakeoverDetails, type AtLimitTakeoverDetails } from './at-limit'
import { isBotToolReceipt, type BotToolReceipt } from './bot-tools'
import { isTemplateExtensionRestore, isTemplateSuggestedTools } from './template-guards'
import { isAgentId, type AgentId } from './agents'
import { isBrowserNote } from './browser'
import type { CommentBatchMessage } from './artifact-comments'
import type { PublishThemeCheckSummary } from './market-inspect'
import type { BackgroundTaskSchedule } from './scheduled-tasks'
import { AGENT_INBOX_LIMITS, isAgentInboxKind, type AgentInboxKind } from './agent-inbox'
import {
  normalizeBotAvatar,
  isBotGrantLevel,
  isBotChangeFailReason,
  isBotProposerInfo,
  isBotRequestSourceKind,
  isBotTargetAccessOutcome,
  type BotAvatar,
  type BotCardFields,
  type BotChangeAction,
  type BotChangeOutcome,
  type BotGrantLevel,
  type BotProposerInfo,
  type BotRequestSourceKind,
  type BotRequestStatus,
  type BotSessionRef,
  type BotSshGrantLevel,
  type BotTargetAccessOutcome,
} from './bots'
import { isBotCardFields } from './bot-card-fields'
import { parseBotDelivery, type BotDelivery } from './bot-delivery'
import { isBotHandoffAsk, type BotHandoffAsk } from './bot-handoff-ask'
import {
  BOT_ROLE_ID,
  isBotTurnAccess,
  parseAskedIn,
  type BotAskedIn,
  type BotTurnAccess,
} from './bot-channel-roles'
import { isBotReplyFile, type BotReplyFile } from './bot-reply-files'
import { isToolDrawing, type ToolDrawing } from './drawing'
import {
  isExternalSubtask,
  parseFromExternalJob,
  type ExternalSubtask,
  type FromExternalApp,
  type FromExternalJob,
} from './external-bots'
import { parseFromChannel, type FromChannel } from './from-channel'
import type { QueuedComments } from './queued-comments'
import type { Platform } from './platform'
import type { PluginItemRef } from './plugin-item-ref'
import {
  isPluginApproval,
  isPluginAttached,
  isPluginRewritten,
  type PluginApprovalEntry,
  type PluginAttached,
  type PluginRewritten,
} from './thread-plugins'
export type { PluginAttached } from './thread-plugins'
import type { WorkflowPermissionMode } from './permission-modes'
import type { LastRequest } from './model-requests'
import type { PromptCacheDrop, TurnCacheTotals } from './prompt-cache'
import type { SuggestionSkippedReason } from './prompt-suggestions'
import type { ProviderProtocol } from './providers'
import type {
  HighRiskMatch,
  SshAccessLevel,
  SshLeaseDurationMinutes,
  SshServerTier,
} from './ssh-vault'
import {
  isSessionFailureReason,
  sanitizeRetryAt,
  SESSION_FAILURE_REASONS,
  type SessionEndedFailure,
  type SessionFailureReason,
} from './session-failure'
import { isTurnUsage, type TurnModelUsage, type TurnUsage } from './turn-usage'

export { FROM_CHANNEL_QUOTE_CHARS, parseFromChannel, type FromChannel } from './from-channel'
export { isQueuedComments, QUEUED_COMMENTS_TEXT, type QueuedComments } from './queued-comments'
export {
  isSessionFailureReason,
  SESSION_FAILURE_REASONS,
  type SessionEndedFailure,
  type SessionFailureReason,
}
import type { BrowserOriginAnswer } from './browser'
import {
  isControlOutcome,
  isControlStep,
  isControlSurface,
  type ControlAsk,
  type ControlOutcome,
  type ControlStep,
  type ControlSurface,
  type SurfaceAccessAnswer,
} from './control'
import type { DeviceAccessAnswer } from './device-agent'
import type {
  ComputerAct,
  ComputerAppAnswer,
  ComputerControl,
  ComputerSetupOutcome,
  ComputerSetupStep,
} from './computer-use'
import { isComputerAppEntryFields, isComputerSetupStep } from './computer-use'
import {
  isFileAccessCopiedFile,
  isFileAccessMode,
  isFileAccessOutcome,
  type FileAccessCopiedFile,
  type FileAccessMode,
  type FileAccessOutcome,
} from './file-access'
import type { ContextReport } from './context'
import type { OutputSpeed } from './output-speed'
import type {
  ListingVisibility,
  MarketProblem,
  PublishAdds,
  PublishHarness,
  PublishKind,
  VersionFinding,
  VersionHoldReason,
} from './market-publish'
import type { MemoryAction, MemoryDraft, MemoryLayer, MemoryWriteStatus } from './memory'
import type { PluginConversion } from './plugin-convert'
import type { ProjectConfigSkippedView } from './project-config-consent'
import {
  isPermissionScope,
  isRoutineReportPolicy,
  isSchedule,
  isTimeLimit,
  ROUTINE_PATH_CHARS,
  ROUTINE_READ_ROOTS_LIMIT,
  type PermissionScope,
  type RoutineHold,
  type RoutineRef,
  type RoutineReportPolicy,
  type Schedule,
  type TimeLimitMinutes,
} from './routines'
import type { CatalogSection, SettingScalar } from './settings-catalog'
import {
  isMcpRestore,
  isMcpSwitchTarget,
  type McpRestore,
  type McpSwitchTarget,
} from './mcp-switch'
import type { TaskDeliverable, Workflow } from './workflow'
import {
  GENUI_FORMAT,
  validateGenUiSpec,
  validateGenUiState,
  type GenUiInteraction,
  type GenUiMode,
  type GenUiSpec,
  type GenUiState,
  type GenUiStatus,
  type GenUiSubmission,
} from './genui'
import {
  DECISION_FORMAT,
  DECISION_LIMITS,
  isDecisionAnswer,
  isDecisionOption,
  isDecisionSnapshot,
  type DecisionAnswer,
  type DecisionAnswerKind,
  type DecisionCompareMode,
  type DecisionOption,
  type DecisionSnapshot,
  type DecisionStatus,
} from './decision'
import type { SwarmMemberInfo, SwarmSnapshot } from './swarm'
import type { SessionImportInfo } from './session-import'
import { textWidth } from './text-width'
import { cutText } from './whole-text'

export type {
  SwarmBadgeSummary,
  SwarmMember,
  SwarmMemberInfo,
  SwarmMemberRole,
  SwarmMemberState,
  SwarmOverview,
  SwarmPost,
  SwarmPostKind,
  SwarmSnapshot,
  SwarmSource,
  SwarmStatus,
  SwarmWorkerRole,
  SwarmWorkspaceMode,
  SwarmWorkstream,
} from './swarm'

export {
  AUTO_AGENT_HARNESSES,
  HARNESS_IDS,
  MULTI_AGENT_HARNESSES,
  SINGLE_VENDOR_HARNESSES,
  addedAgentId,
  harnessOf,
  isAgentId,
  isDefaultAgent,
  isHarnessId,
  isMultiVendorAgent,
  reorderAgentOrder,
  sortAgentIds,
  type AgentId,
  type HarnessId,
} from './agents'
export type { TurnModelUsage, TurnUsage }

export type SessionStatus =
  | 'starting' // agent starting, or session/new, load or resume in flight
  | 'auth_required'
  | 'ready'
  | 'running' // a prompt turn is in progress
  | 'awaiting_permission' // running, with at least one unanswered permission request
  | 'failed' // could not start or recover; needs user action
  | 'closed'

/** 会话当前选用的第三方模型服务商（为空或缺省表示走默认透传 / 官方账号）。 */
export interface SessionProviderView {
  providerId: string
  model: string
  protocol?: ProviderProtocol
}

/** Where a restart of a session's agent the user asked for stands. */
export type SessionRestartState = 'waiting' | 'running'

/** 会话运行中预约在当前回合结束后生效的模型服务商切换目标（仅内存态，不持久化）。 */
export interface PendingSessionProvider {
  provider: SessionProviderView | null
  sameProtocol: boolean
}

/** Read-only metadata of the active role on a session, without its instructions body. */
export interface SessionRoleView {
  name: string
  title: string
}

export interface SessionView {
  id: string // Kettu id; ACP ids are only unique per agent
  agentId: AgentId
  projectPath: string // canonical absolute path
  acpSessionId: string | null
  status: SessionStatus
  title: string | null
  /** Active role metadata; null or omitted when running without a role. */
  role?: SessionRoleView | null
  /** 会话选用的模型服务商；为 null 或缺省时不注入服务商覆盖。 */
  provider?: SessionProviderView | null
  /** Ephemeral：会话运行中预约在当前回合结束后切换的模型服务商目标；无预约时为 null 或缺省。 */
  pendingProvider?: PendingSessionProvider | null
  config: ConfigOption[]
  commands: SlashCommand[]
  usage: SessionUsage | null
  /** Ephemeral context snapshot; absent on hosts that only answer context requests. */
  context?: ContextReport
  /** `canStartOver`: the agent may no longer have the session, so a new conversation is offered. */
  error: { message: string; detail?: string; canStartOver?: true } | null
  turnStartedAt: number | null
  turnStartUsed: number | null // usage.used when the running turn started, for what it adds
  createdAt: number
  updatedAt: number
  parentId: string | null // the parent session, for sub-sessions
  origin: 'user' | 'subagent' | 'routine' | 'task' | 'bot_main' | 'bot_work'
  /** Metadata when this session was imported into Kettu (tier, source harness, external worktree). */
  importInfo?: SessionImportInfo | null
  subagent: SubagentInfo | null // set when origin is 'subagent'
  routine: RoutineRef | null // set when origin is 'routine'
  /** Owning Bot metadata when this session is a Bot main or work session. */
  bot?: BotSessionRef | null
  queue: QueuedPrompt[] // prompts waiting for the running turn to end, oldest first
  queuePaused: boolean // after Stop, a failed turn or a restart, until the user resumes it
  /**
   * Read-only tasks sent from another session (such as a parent/main session) waiting in
   * `pendingInterSession` in FIFO order; absent or empty when none. Kept separate from `queue`.
   */
  pendingInterSession?: PendingInterSessionTask[]
  /**
   * Ephemeral: the library's MCP servers added or changed since the agent attached, by name, which
   * reach the session once it attaches again; absent or empty when none.
   */
  mcpChanged?: string[]
  /**
   * Ephemeral: the agent runs with other servers or skills than it would start with now, and the
   * user has not yet chosen to go on so; a restart takes them in.
   */
  restartHint?: boolean
  /** Ephemeral: a restart of the agent waits for the turn to end, or is under way. */
  restart?: SessionRestartState | null
  /**
   * Ephemeral: non-null when this session's project config (settings/skills, hooks, or MCP servers)
   * was previously skipped and is currently not loaded; absent or null for normal projects.
   */
  projectConfigSkipped?: ProjectConfigSkippedView | null
  /** Ephemeral: set while the session holds the computer, with the app it last used. */
  computer?: ComputerUseView | null
  /**
   * Ephemeral: the commands and monitors the agent left running, and those that ended since,
   * oldest first. Absent for an agent that reports none.
   */
  background?: BackgroundTaskView[]
  /**
   * Ephemeral: the agent finished its reply and is idle waiting for background work (sub-agents,
   * background commands, or scheduled timers) while its prompt stays open.
   */
  waitingBackground?: boolean
  /**
   * Ephemeral: live model-wait or stream-retry state for the running turn, set when a turn has
   * gone silent with no executing tools/blocking waits or when the upstream agent/protocol reports
   * a retryable request/stream timeout. Cleared on new stream output, tool activity, or turn end.
   */
  modelWait?: TurnWaitState | null
  /**
   * Ephemeral: the agent's own estimate of the tokens in the thought it is in now, which starts
   * over with each thought; null or absent when it is in none or sends no estimate. Never usage.
   */
  thinkingTokens?: number | null
  /** How fast the model writes; null after a turn whose requests could not be timed. */
  speed?: OutputSpeed | null
  /** Latest main-thread request, used for real cache hit rate and usage details. */
  lastRequest?: LastRequest | null
  /** Cumulative prompt cache totals across requests in the current or latest turn. */
  turnCache?: TurnCacheTotals | null
  /**
   * Ephemeral: measured prompt cache hit drop after the latest completed turn, compared against
   * the prior comparable baseline; null once the next turn starts or when no drop occurred.
   */
  cacheDrop?: PromptCacheDrop | null
  /**
   * Ephemeral: the agent's guess at the user's next message after a turn, which the empty
   * composer offers; null once the next turn starts.
   */
  suggestion?: string | null
  /**
   * Ephemeral: why next-message suggestion generation was skipped after the latest eligible turn
   * (such as exceeding the fork-route context threshold); null once cleared or a suggestion arrives.
   */
  suggestionSkippedReason?: SuggestionSkippedReason | null
  /** Questions asked beside the session, never part of its conversation. Absent for subagents. */
  sideChat?: SideChatView
  /** Ephemeral: a program outside Kettu, such as a terminal, has the agent's session open. */
  heldOutside?: boolean
  /** Set while an edit from a message holds the turns from it aside, until the next send. */
  rewound?: RewoundView | null
  /** The agent said this conversation cannot be cut, as a Codex thread of the older format. */
  noRewind?: boolean
  /**
   * The agent cannot fork this conversation to rewind past its first prompt (for example, an
   * Antigravity session that has invoked subagents); only editing the first prompt remains valid.
   */
  noForkRewind?: boolean
  /**
   * Ephemeral: live extension status entries and text widgets for this session (such as Pi
   * `setStatus` and `setWidget`). Absent or null when none are active.
   */
  extensionUi?: ExtensionUiView | null
  /**
   * Persisted marker set when an actively running turn was interrupted by a host restart, update,
   * or unexpected crash. Cleared once the user resumes, sends a new prompt, dismisses, or archives.
   */
  interrupted?: SessionInterrupted | null
  /** 当前会话关联的 Swarm 协同全量快照；非 Swarm 会话缺省或为 null。 */
  swarm?: SwarmSnapshot | null
}

/** Ephemeral model-wait / stream-retry progress for the currently running turn. */
export interface TurnWaitState {
  /** Epoch ms of the last substantive turn activity (prompt dispatch, last chunk, or tool end). */
  since: number
  /**
   * The response under way already wrote a thought or reply before it went quiet, and `since` is
   * its last text. Absent while nothing of the response has arrived, and during retries.
   */
  responded?: true
  /** 1-based retry attempt count when upstream retry/timeout events are known. */
  attempt?: number
  /** Upper bound on retries when reported by the upstream protocol. */
  maxAttempts?: number
  /** Concise, sanitized description of the most recent retry or timeout error. */
  error?: string
  /** Epoch ms when the next retry is scheduled, when reported by upstream backoff. */
  nextRetryAt?: number
}

/** Why an actively running session was interrupted before its turn finished. */
export type SessionInterruptedReason = 'update' | 'restart' | 'crash'

/** Persisted metadata describing a running session interrupted by a restart, update, or crash. */
export interface SessionInterrupted {
  /** Epoch ms when the interruption was recorded (shutdown time or last active heartbeat). */
  at: number
  /** What interrupted the turn: an app update, a graceful restart/quit, or an unexpected crash. */
  reason: SessionInterruptedReason
  /** True when the turn was waiting for user approval or input when interrupted. */
  waitingForUser?: boolean
  /** True when the session was waiting on background tasks, timers, or subagents when interrupted. */
  waitingBackground?: boolean
  /** True when a loop, cron job or timer was set to wake the session again when interrupted. */
  scheduled?: boolean
  /** Previous app version when interrupted by an update restart. */
  fromVersion?: string
  /** With `restart`: the user restarted the agent host alone, which did not answer any more. */
  hostOnly?: boolean
}

/** Placement of an agent extension text widget relative to the session composer. */
export type ExtensionWidgetPlacement = 'aboveEditor' | 'belowEditor'

/** A live status entry published by a native agent extension (for example Pi `setStatus`). */
export interface ExtensionStatusView {
  key: string
  text: string
}

/** A live text widget published by a native agent extension (for example Pi `setWidget`). */
export interface ExtensionWidgetView {
  key: string
  lines: string[]
  placement: ExtensionWidgetPlacement
}

/** Ephemeral per-session UI state published by native agent extensions. */
export interface ExtensionUiView {
  statuses: ExtensionStatusView[]
  widgets: ExtensionWidgetView[]
}

export interface RewoundView {
  /** The turns set aside, which Put back brings back. */
  turns: number
}

/**
 * How a session's side questions are answered: Claude Code's own side question, which sees the
 * whole conversation with the running turn; an ephemeral fork of the Codex thread through its last
 * finished turn; a hidden session of the same agent given carried context; or, for an agent whose
 * hidden sessions are not removed cleanly, a hidden session of another agent the user picks.
 */
export type SideChatRoute = 'claude' | 'codex' | 'fork' | 'hidden' | 'none'

export interface SideChatView {
  route: SideChatRoute
  /** The agent the user picked to answer for a session whose route is `none`. */
  answerAgent: AgentId | null
  entries: SideChatEntry[]
  /** Ephemeral pending side questions waiting behind an active answer, oldest first. */
  queue?: SideChatQueuedItem[]
  /** Ephemeral: true while the active side-chat run accepts live steering input. */
  canSteer?: boolean
}

/** An image attached to a side-chat question, queued item, or steered follow-up. */
export interface SideChatImage {
  /** Unique id within the side chat, for rendering keys and media viewer lookup. */
  id: string
  /** Display name, such as "Image 1" or the chosen file's name. */
  name: string
  mimeType: string
  /** Raw image byte size (after any client-side scaling). */
  size: number
  /** 224 px WebP/PNG/JPEG data URL thumbnail for instant preview without fetching the blob. */
  thumb: string | null
  /** SHA-256 hex hash of the bytes stored in the session's thread blob store. */
  blob: string
}

/** A side question waiting for the currently running side question to finish. */
export interface SideChatQueuedItem {
  id: string
  question: string
  /** A passage of a reply the question is about. */
  quote: string | null
  /** Optional images attached to this queued side question. */
  images?: SideChatImage[]
  /** The agent picked to answer when overriding or when the session's own agent cannot. */
  agentId?: AgentId | null
  /** Optional model override for this queued side question. */
  model?: string | null
  /** Optional reasoning effort override for this queued side question. */
  effort?: string | null
  /** Optional fast-mode override for this queued side question. */
  fast?: boolean | null
  queuedAt: number
}

/** Supplemental guidance steered directly into an actively running side-chat turn. */
export interface SideChatSteer {
  id: string
  question: string
  quote: string | null
  /** Optional images attached to this steered follow-up. */
  images?: SideChatImage[]
  at: number
}

export interface SideChatEntry {
  id: string
  question: string
  /** A passage of a reply the question is about. */
  quote: string | null
  /** Optional images attached to this side question (stored in the session's blob store). */
  images?: SideChatImage[]
  /** The agent that answers it, which is another one for a session whose route is `none`. */
  agentId: AgentId
  model?: string | null // Optional model override requested for this side question.
  answeredModel?: string | null // Model that answered this side question, recorded on completion.
  /** Optional reasoning effort override requested for this side question. */
  effort?: string | null
  /** Optional fast-mode override requested for this side question. */
  fast?: boolean | null
  route: Exclude<SideChatRoute, 'none'>
  status: 'answering' | 'answered' | 'failed' | 'stopped'
  /** Markdown; grows while a streamed answer arrives. */
  answer: string
  /** What a read-only answer looked at first. */
  steps: SideChatStep[]
  /** Supplemental guidance steered into this turn while it was running. */
  steers?: SideChatSteer[]
  /** What the answer saw of the conversation, and how it got it. */
  saw: SideChatSaw | null
  error: string | null
  askedAt: number
  answeredAt: number | null
}

export interface SideChatStep {
  kind: 'read' | 'search' | 'run' | 'other'
  title: string
}

/**
 * Where a side question's answer got the conversation: the agent's own side question, the agent's
 * fork of the session, or a text copy Kettu built.
 */
export interface SideChatSaw {
  source: 'agent' | 'fork' | 'copy'
  /** The turns the agent's compaction folded into a summary, which are not in what it saw. */
  compacted: number
  /** For a copy: its turns of the conversation's, whether the first request stands apart, its size. */
  copy: { turns: number; total: number; first: boolean; bytes: number } | null
  /** The route tried first, when the answer fell back from it to another. */
  fellBackFrom: 'claude' | 'codex' | 'fork' | null
}

export type { BackgroundTaskSchedule }

/** 后台任务在看板上的停止能力分级。 */
export type BackgroundTaskStopCapability = 'native' | 'process_tree' | 'ask_agent' | 'none'

/** A command or monitor an agent runs beside its turn, as the session board lists it. */
export interface BackgroundTaskView {
  id: string
  kind: 'shell' | 'monitor' | 'workflow' | 'other'
  /** What the agent said it does, or its command. */
  title: string
  /** The shell command, for a command task whose tool call is known. */
  command?: string
  status: 'running' | 'completed' | 'failed' | 'stopped'
  startedAt: number
  endedAt: number | null
  /** How it ended, as the agent reported it; null while it runs. */
  summary: string | null
  /**
   * Set for a command that runs on in its own tool call: that call's entry, which stays running
   * while it does.
   */
  entryId?: string
  /** 后台任务可使用的停止路径；缺失时按历史约定推断（无 entryId 走 native，有则 none）。 */
  stopCapability?: BackgroundTaskStopCapability
  /** 是否支持通过 sessions.taskOutput 读取任务实时输出；缺失时按历史约定推断（无 entryId 为 true）。 */
  outputReadable?: boolean
  /** Whether this task is a passive daemon (e.g. dev/preview server or daemon cron) that outlives its turn without reporting completion back. */
  daemon?: boolean
  /** Optional timer, cron, or timeout-watch metadata. */
  schedule?: BackgroundTaskSchedule
}

/** 解析后台任务的停止能力，兼容未显式上报新字段的旧快照或远端主机。 */
export function backgroundTaskStopCapability(
  task: Pick<BackgroundTaskView, 'stopCapability' | 'entryId'>,
): BackgroundTaskStopCapability {
  if (task.stopCapability !== undefined) return task.stopCapability
  return task.entryId === undefined ? 'native' : 'none'
}

/** 判断后台任务是否支持拉取实时输出，兼容未显式上报新字段的旧快照或远端主机。 */
export function backgroundTaskOutputReadable(
  task: Pick<BackgroundTaskView, 'outputReadable' | 'entryId' | 'kind'>,
): boolean {
  // Hosts before 0.1.103 say a workflow's output can be read, which its agent always refuses.
  if (task.kind === 'workflow') return false
  if (task.outputReadable !== undefined) return task.outputReadable
  return task.entryId === undefined
}

/** A session's hold on the computer, which the label on its composer shows. */
export interface ComputerUseView {
  /** The name of the app it last read or drove; null before its first. */
  app: string | null
  /** Where that app lies, for its icon: the bundle on macOS, the executable elsewhere. */
  appPath?: string | null
  /** Whether its latest call to that app only read the window or acted on it. */
  action?: 'read' | 'act' | null
  /** The agent, or the user once they took the app over: the agent's calls then wait. */
  control?: ComputerControl
  /** Set when the agent asked the user to do a human-only step (sign-in, 2FA, approval). */
  ask?: ControlAsk | null
  /** Whether the active hold uses window-level AX tree or full-screen Remote Desktop vision. */
  surface?: 'window' | 'screen'
  /** The window it last read or drove, for the Computer pane; null before its first. */
  window?: { id: number; title: string | null } | null
  /** Its latest action in that window, where the pane draws its pointer. */
  act?: ComputerAct | null
  /** When this local session is automating a paired remote computer via `host`, that target host. */
  remoteHost?: { hostId: string; hostName: string } | null
}

/** Maximum code points kept in a pending inter-session task preview summary. */
export const PENDING_INTER_SESSION_SUMMARY_CHARS = 240

/**
 * Read-only view of a task queued on a session's `pendingInterSession` channel (for example, a
 * follow-up task dispatched by a parent/main session while a child session is running).
 */
export interface PendingInterSessionTask {
  id: string
  /** 1-based FIFO position in the waiting inter-session task queue. */
  order: number
  /** Concise single-line task preview (whitespace collapsed and bounded in length). */
  summary: string
  /** Epoch ms when the task was enqueued. */
  enqueuedAt: number
  /** Display label of the sending session or Bot, when available. */
  sourceLabel: string | null
  /** Origin session id, when dispatched by another session. */
  sourceSessionId?: string
  /** Origin host display name, when dispatched from another paired host. */
  sourceHostName?: string
}

/**
 * Delivery semantics for an inter-session prompt:
 * - `'notification'`: passive child completion report or non-directive notification
 * - `'directive'`: active follow-up task instruction (e.g. `send_message`)
 */
export type InterSessionKind = 'notification' | 'directive'

export interface QueuedPrompt {
  id: string
  content: UserContent[]
  at: number
  /** Set for a prompt another session's agent sent: whose it is, for its label. */
  from?: FromSession
  /** Set for a prompt a paired device queued. */
  device?: FromDevice
  /** Set for a message Kettu sends as the answer a card already shows, such as a plan's approval. */
  approval?: true
  /** Set for a message Kettu itself wrote to the agent, such as a workflow step's reminder. */
  kettu?: true
  /** Set for a message built from comments on passages, for its row in the queue. */
  comments?: QueuedComments
  /** Set for a message built from an artifact comment batch, binding it to the batch & card UI. */
  commentBatch?: CommentBatchMessage
  /** Set for a message the owner sent from a Bot's chat channel. */
  channel?: FromChannel
  /**
   * Explicit inter-session delivery semantics when queued on `pendingInterSession`:
   * `'notification'` for passive completion reports and non-directive notifications,
   * `'directive'` for active follow-up task instructions (e.g. `send_message`).
   */
  interSessionKind?: InterSessionKind
  /** Sent with `now`, so it may stop what the agent does. */
  now?: true
  /** The entry it had in a turn that was cut off before the agent read it. */
  steeredEntry?: string
  /**
   * Set while the end of the app kept a message from its agent: the entry it had in the thread.
   * Continuing the session sends it instead of asking the agent to go on.
   */
  unsentEntry?: string
}

/** Kettu's report of a turn a started child session ended for its starter. */
export interface FromSessionEnded {
  agent: string
  stopReason: StopReason | null
  /** 1-based round number in the child session when this turn ended. */
  round?: number
  /** Epoch ms when the child session's round finished. */
  completedAt?: number
  /** Target entry id in the child session for this round (its starting user entry). */
  entryId?: string
  /** Stored position of `entryId` in the child session, for paged loading on jump. */
  pos?: number
  /**
   * Allowlisted structured failure category when `stopReason === null` and the failure was reliably
   * classified. Omitted for non-failed turns and unclassifiable errors.
   */
  failureReason?: SessionFailureReason
  /**
   * Explicit-source epoch ms when retrying is expected to succeed. Only set when
   * `stopReason === null` and `failureReason` is present.
   */
  retryAt?: number
}

/** The session that started or messaged another one through the session tools. */
export interface FromSession {
  sessionId: string
  title: string
  /** Optional origin host id when sent across paired hosts (null for local host). */
  hostId?: string | null
  /** Optional display name of the origin host for cross-host attribution labels. */
  hostName?: string
  /** The sender asked not to be told when the turn this message begins ends. */
  report?: false
  /**
   * Set on Kettu's report of a turn the receiver asked this session for: the agent's name, how
   * the turn ended (null for a failure), and optional round metadata. The thread and composer
   * queue draw the notification from these, not from the message text.
   */
  ended?: FromSessionEnded
  /** Set when a Bot wrote into one of the user's own sessions: who it is, and the level it had. */
  bot?: FromBot
  /** Set on Kettu's report of a job handed to a Bot: what came back, drawn as a card. */
  handoff?: FromHandoff
  /** Set on a job handed to an external Bot, whose account got these words as they are. */
  job?: FromExternalJob
  /**
   * Set on a message Kettu itself sent to a Bot's session about its work, such as the wake for a
   * work session's request or the prompt that resumes cut-off work: drawn as an event line from
   * these fields, never as the text the agent got.
   */
  event?: FromKettuEvent
  /** The sender's turn was set off by someone else's text, so the receiver's is too. */
  outside?: true
  /** The delivery id of the webhook call the message carries. */
  webhookCall?: string
  /** The ID a shared app's channel gave the message it carries, so none is taken twice. */
  channelMessage?: string
  /** What whoever asked for the reported work from outside may do, which its report runs at. */
  access?: BotTurnAccess
  /** The role whoever asked has on their channel. */
  role?: string
  /** Where they asked, when chats of the platform share a session. */
  askedIn?: BotAskedIn
  /**
   * A plugin sent it, by its id; `title` is then the plugin's and `sessionId` its starter mark,
   * which is no session. The thread names the plugin, never the user.
   */
  plugin?: string
}

/** What a Bot's work session waits on when Kettu wakes the Bot's chat to decide it. */
export type FromWorkAsk = 'permission' | 'question' | 'plan' | 'elicitation'

/** What an interrupted session was waiting on before a host restart, update, or crash. */
export type InterruptedResumeWaiting = 'background' | 'user'

/** Event carried by a Kettu divider entry: resuming an interrupted session, retrying, or file access. */
export type KettuDividerEvent =
  | {
      kind: 'resumed'
      reason: SessionInterruptedReason
      waiting?: InterruptedResumeWaiting
      version?: string
    }
  | { kind: 'retried' }
  | { kind: 'file_access_reopened' }
  | { kind: 'file_access_allowed'; label: string }

/** What a message Kettu sent to a session on its own was for. */
export type FromKettuEvent =
  | { kind: 'work_asks'; ask: FromWorkAsk; label: string }
  /** A Bot's work session still runs but has done nothing for `minutes`. */
  | { kind: 'work_stall'; minutes: number }
  | { kind: 'resumed'; reason: 'cut' | 'background' | 'released' }
  | KettuDividerEvent
  | {
      kind: 'decision_answer'
      decisionId: string
      answer: DecisionAnswerKind
      optionId?: string
      optionLabel?: string
      note?: string
    }
  | {
      kind: 'decision_undo'
      decisionId: string
      title?: string
    }
  | {
      kind: 'inbox_answer'
      inboxId: string
      inboxKind: AgentInboxKind
      title?: string
      label?: string
      note?: string
    }

/** Whether a Kettu event renders as a full-width divider rather than an inline event line. */
export function isKettuDividerEvent(event: FromKettuEvent): event is KettuDividerEvent {
  return (
    event.kind === 'retried' ||
    event.kind === 'file_access_reopened' ||
    event.kind === 'file_access_allowed' ||
    (event.kind === 'resumed' &&
      (event.reason === 'update' || event.reason === 'restart' || event.reason === 'crash'))
  )
}

/** The most characters of a work request's label an event line carries. */
export const FROM_EVENT_LABEL_CHARS = 200

/** The most characters of a recorded app version on a resume event. */
export const FROM_EVENT_VERSION_CHARS = 64

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\r\n\x00-\x1f\x7f]/

export function parseFromKettuEvent(value: unknown): FromKettuEvent | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (raw.kind === 'work_asks') {
    if (
      raw.ask !== 'permission' &&
      raw.ask !== 'question' &&
      raw.ask !== 'plan' &&
      raw.ask !== 'elicitation'
    ) {
      return undefined
    }
    const label = typeof raw.label === 'string' ? cutText(raw.label, FROM_EVENT_LABEL_CHARS) : ''
    return { kind: 'work_asks', ask: raw.ask, label }
  }
  if (raw.kind === 'work_stall') {
    if (typeof raw.minutes !== 'number' || !Number.isSafeInteger(raw.minutes) || raw.minutes < 1) {
      return undefined
    }
    return { kind: 'work_stall', minutes: raw.minutes }
  }
  if (raw.kind === 'resumed') {
    if (raw.reason === 'cut' || raw.reason === 'background' || raw.reason === 'released') {
      return { kind: 'resumed', reason: raw.reason }
    }
    if (raw.reason === 'update' || raw.reason === 'restart' || raw.reason === 'crash') {
      let waiting: InterruptedResumeWaiting | undefined
      if (raw.waiting !== undefined) {
        if (raw.waiting !== 'background' && raw.waiting !== 'user') return undefined
        waiting = raw.waiting
      }
      let version: string | undefined
      if (raw.version !== undefined) {
        if (typeof raw.version !== 'string') return undefined
        const trimmed = raw.version.trim()
        if (trimmed === '' || CONTROL_CHAR_RE.test(trimmed)) return undefined
        version = trimmed.slice(0, FROM_EVENT_VERSION_CHARS)
      }
      return {
        kind: 'resumed',
        reason: raw.reason,
        ...(waiting !== undefined ? { waiting } : {}),
        ...(version !== undefined ? { version } : {}),
      }
    }
    return undefined
  }
  if (raw.kind === 'retried') {
    return { kind: 'retried' }
  }
  if (raw.kind === 'file_access_reopened') {
    return { kind: 'file_access_reopened' }
  }
  if (raw.kind === 'file_access_allowed') {
    if (typeof raw.label !== 'string') return undefined
    const label = raw.label.trim()
    if (label === '' || CONTROL_CHAR_RE.test(label)) return undefined
    return { kind: 'file_access_allowed', label: cutText(label, FROM_EVENT_LABEL_CHARS) }
  }
  if (raw.kind === 'decision_answer') {
    if (typeof raw.decisionId !== 'string' || raw.decisionId === '') return undefined
    if (raw.answer !== 'pick' && raw.answer !== 'revise' && raw.answer !== 'none') return undefined
    const optionId =
      typeof raw.optionId === 'string' && raw.optionId !== ''
        ? raw.optionId.slice(0, DECISION_LIMITS.maxOptionIdChars)
        : undefined
    const optionLabel =
      typeof raw.optionLabel === 'string' && raw.optionLabel !== ''
        ? cutText(raw.optionLabel, FROM_EVENT_LABEL_CHARS)
        : undefined
    const note =
      typeof raw.note === 'string' && raw.note !== ''
        ? cutText(raw.note, FROM_EVENT_LABEL_CHARS)
        : undefined
    return {
      kind: 'decision_answer',
      decisionId: raw.decisionId.slice(0, DECISION_LIMITS.maxIdChars),
      answer: raw.answer,
      ...(optionId !== undefined ? { optionId } : {}),
      ...(optionLabel !== undefined ? { optionLabel } : {}),
      ...(note !== undefined ? { note } : {}),
    }
  }
  if (raw.kind === 'decision_undo') {
    if (typeof raw.decisionId !== 'string' || raw.decisionId === '') return undefined
    const title =
      typeof raw.title === 'string' && raw.title !== ''
        ? cutText(raw.title, FROM_EVENT_LABEL_CHARS)
        : undefined
    return {
      kind: 'decision_undo',
      decisionId: raw.decisionId.slice(0, DECISION_LIMITS.maxIdChars),
      ...(title !== undefined ? { title } : {}),
    }
  }
  if (raw.kind === 'inbox_answer') {
    if (typeof raw.inboxId !== 'string' || raw.inboxId === '') return undefined
    if (!isAgentInboxKind(raw.inboxKind)) return undefined
    const title =
      typeof raw.title === 'string' && raw.title !== ''
        ? cutText(raw.title, FROM_EVENT_LABEL_CHARS)
        : undefined
    const label =
      typeof raw.label === 'string' && raw.label !== ''
        ? cutText(raw.label, FROM_EVENT_LABEL_CHARS)
        : undefined
    const note =
      typeof raw.note === 'string' && raw.note !== ''
        ? cutText(raw.note, FROM_EVENT_LABEL_CHARS)
        : undefined
    return {
      kind: 'inbox_answer',
      inboxId: raw.inboxId.slice(0, AGENT_INBOX_LIMITS.maxIdChars),
      inboxKind: raw.inboxKind,
      ...(title !== undefined ? { title } : {}),
      ...(label !== undefined ? { label } : {}),
      ...(note !== undefined ? { note } : {}),
    }
  }
  return undefined
}

/** A file a Bot handed back with a job's result, in its own space. */
export interface FromHandoffFile {
  name: string
  /** Its path in the Bot's space, relative to the space's root. */
  path: string
  bytes: number
}

/** The result of a job handed to a Bot, as its report carries it. */
export interface FromHandoff {
  id: string
  botId: string
  name: string
  avatar?: BotAvatar
  title: string
  status: 'completed' | 'failed'
  result: string | null
  tookMs: number
  files?: FromHandoffFile[]
  /** Sent by the Bot on its own after the job's answer had gone back. */
  later?: true
}

/** The most files one hand-off brings back. */
export const FROM_HANDOFF_MAX_FILES = 10

function parseFromHandoffFile(value: unknown): FromHandoffFile | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.name !== 'string' || raw.name === '' || typeof raw.path !== 'string') {
    return undefined
  }
  if (
    raw.path === '' ||
    raw.path.startsWith('/') ||
    raw.path.includes('\\') ||
    raw.path.split('/').includes('..')
  ) {
    return undefined
  }
  const bytes =
    typeof raw.bytes === 'number' && Number.isFinite(raw.bytes) && raw.bytes >= 0 ? raw.bytes : 0
  return { name: raw.name, path: raw.path, bytes }
}

function parseFromHandoff(value: unknown): FromHandoff | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (
    typeof raw.id !== 'string' ||
    typeof raw.botId !== 'string' ||
    typeof raw.name !== 'string' ||
    typeof raw.title !== 'string' ||
    (raw.status !== 'completed' && raw.status !== 'failed')
  ) {
    return undefined
  }
  const avatar = normalizeBotAvatar(raw.avatar)
  const files = Array.isArray(raw.files)
    ? raw.files
        .map(parseFromHandoffFile)
        .filter((file): file is FromHandoffFile => file !== undefined)
        .slice(0, FROM_HANDOFF_MAX_FILES)
    : []
  return {
    id: raw.id,
    botId: raw.botId,
    name: raw.name,
    ...(avatar ? { avatar } : {}),
    title: raw.title,
    status: raw.status,
    result: typeof raw.result === 'string' ? raw.result : null,
    tookMs: typeof raw.tookMs === 'number' && Number.isFinite(raw.tookMs) ? raw.tookMs : 0,
    ...(files.length > 0 ? { files } : {}),
    ...(raw.later === true ? { later: true as const } : {}),
  }
}

/** The Bot a message came from, and the level the turn it starts may run at, at most. */
export interface FromBot {
  id: string
  name: string
  avatar?: BotAvatar
  level: BotGrantLevel
}

function parseFromBot(value: unknown): FromBot | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.id !== 'string' || raw.id === '' || typeof raw.name !== 'string') return undefined
  if (!isBotGrantLevel(raw.level)) return undefined
  const avatar = normalizeBotAvatar(raw.avatar)
  return {
    id: raw.id,
    name: raw.name,
    ...(avatar ? { avatar } : {}),
    level: raw.level,
  }
}

const STOP_REASONS: ReadonlySet<unknown> = new Set<StopReason>([
  'end_turn',
  'max_tokens',
  'max_turn_requests',
  'refusal',
  'cancelled',
])

export function isStopReason(value: unknown): value is StopReason {
  return STOP_REASONS.has(value)
}

/** Parses and sanitizes report ending metadata, keeping legacy reports without round fields. */
export function parseFromSessionEnded(value: unknown): FromSessionEnded | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.agent !== 'string') return undefined
  if (raw.stopReason !== null && !isStopReason(raw.stopReason)) return undefined
  const round =
    typeof raw.round === 'number' && Number.isSafeInteger(raw.round) && raw.round >= 1
      ? raw.round
      : undefined
  const completedAt =
    typeof raw.completedAt === 'number' && Number.isFinite(raw.completedAt) && raw.completedAt > 0
      ? raw.completedAt
      : undefined
  const entryId = typeof raw.entryId === 'string' && raw.entryId !== '' ? raw.entryId : undefined
  const pos =
    typeof raw.pos === 'number' && Number.isSafeInteger(raw.pos) && raw.pos >= 0
      ? raw.pos
      : undefined
  const failureReason =
    raw.stopReason === null && isSessionFailureReason(raw.failureReason)
      ? raw.failureReason
      : undefined
  const retryAt =
    failureReason !== undefined ? sanitizeRetryAt(raw.retryAt, completedAt) : undefined
  return {
    agent: raw.agent,
    stopReason: raw.stopReason,
    ...(round !== undefined ? { round } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(entryId !== undefined ? { entryId } : {}),
    ...(pos !== undefined ? { pos } : {}),
    ...(failureReason !== undefined ? { failureReason } : {}),
    ...(retryAt !== undefined ? { retryAt } : {}),
  }
}

/** Parses a `FromSession` origin from stored or wire data, dropping malformed optional fields. */
export function parseFromSession(value: unknown): FromSession | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.sessionId !== 'string' || typeof raw.title !== 'string') return undefined
  // A Bot's message without its level could run wider than the Bot may; drop the whole origin.
  const bot = raw.bot === undefined ? undefined : parseFromBot(raw.bot)
  if (raw.bot !== undefined && bot === undefined) return undefined
  const ended = parseFromSessionEnded(raw.ended)
  const hostId =
    raw.hostId === null
      ? null
      : typeof raw.hostId === 'string' && raw.hostId.trim() !== ''
        ? raw.hostId
        : undefined
  const hostName =
    typeof raw.hostName === 'string' && raw.hostName.trim() !== '' ? raw.hostName : undefined
  const handoff = parseFromHandoff(raw.handoff)
  const job = parseFromExternalJob(raw.job)
  const event = parseFromKettuEvent(raw.event)
  const askedIn = parseAskedIn(raw.askedIn)
  return {
    sessionId: raw.sessionId,
    title: raw.title,
    ...(hostId !== undefined ? { hostId } : {}),
    ...(hostName !== undefined ? { hostName } : {}),
    ...(raw.report === false ? { report: false as const } : {}),
    ...(ended ? { ended } : {}),
    ...(bot ? { bot } : {}),
    ...(handoff ? { handoff } : {}),
    ...(job ? { job } : {}),
    ...(event ? { event } : {}),
    ...(raw.outside === true ? { outside: true as const } : {}),
    ...(isWebhookCallId(raw.webhookCall) ? { webhookCall: raw.webhookCall } : {}),
    ...(typeof raw.channelMessage === 'string' && raw.channelMessage !== ''
      ? { channelMessage: raw.channelMessage }
      : {}),
    ...(isBotTurnAccess(raw.access) ? { access: raw.access } : {}),
    ...(typeof raw.role === 'string' && BOT_ROLE_ID.test(raw.role) ? { role: raw.role } : {}),
    ...(askedIn ? { askedIn } : {}),
    ...(typeof raw.plugin === 'string' && raw.plugin !== '' ? { plugin: raw.plugin } : {}),
  }
}

export function isWebhookCallId(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value.length <= 80
}

/** The paired device a message or answer came from, under the name the host lists it by. */
export interface FromDevice {
  id: string
  name: string
}

/** 会话级费用的来源口径：`reported` 为协议层实报，`estimated` 为按各轮 `turn_end.usage.costUsd` 估算兜底。 */
export type SessionUsageCostSource = 'reported' | 'estimated'

/** 会话级费用信息；未携带 `source` 的旧数据或旧服务端响应向后兼容视为实报。 */
export interface SessionUsageCost {
  amount: number
  currency: string
  source?: SessionUsageCostSource
  /** 仅在 `source === 'estimated'` 且存在无定价轮次或模型时置为 `true`。 */
  partial?: true
}

export interface SessionUsage {
  used: number // tokens in the context window now
  size: number // the context window
  /** Auto-compact threshold in tokens when configured strictly below `size`. */
  autoCompactWindow?: number
  cost: SessionUsageCost | null
  tokens: TokenTotals | null // session totals, when the agent reports them
  cache?: PromptCache // the main thread's prompt cache, from its first request on
  /** True right after compaction while waiting for the next model request's fresh count. */
  pending?: boolean
}

export interface PromptCache {
  lastRequestAt: number // when Kettu saw the main thread's latest request
  ttl: number | null // ms the cache lasts, when the agent's own transcript says
}

export interface TokenTotals {
  total: number
  /** Input neither read from nor written to the cache, which `cacheRead` and `cacheWrite` count. */
  input: number
  output: number
  thought: number | null
  cacheRead: number | null
  cacheWrite: number | null
}

export interface SubagentInfo {
  description: string | null // the parent's description of the child's purpose
  canCancel: boolean // the child's `capabilities.cancel`
  stateKnown: boolean // false after an `unknown` state, until a known one arrives
  stopReason: string | null // from the last `idle` state
  model?: string // the model id of the child's latest request, which can differ from its parent's
  effort?: string // that request's effort, by the agent's own name for the level, when it tells
  /** 当该子代理隶属于某个 Swarm 协同组时的成员元数据。 */
  swarmMember?: SwarmMemberInfo | null
}

/** The most of a command or a file name that counts as one line, in the cells `textWidth` counts. */
export const ONE_LINE_CELLS = 60

/**
 * A command of more than one step, or too long for one line: a card shows it in full below its
 * header, and a notification, which shows one line, does not offer to allow it.
 */
export function previewsCommand(command: string): boolean {
  return /&&|\|\||[;|\n]/.test(command) || textWidth(command) > ONE_LINE_CELLS
}

/**
 * Whether a slash entry is an exclusive leading command (like `/compact` or a `.md` command)
 * or a stackable skill that can be combined multiple times in one message.
 */
export type SlashCommandKind = 'command' | 'skill'

export interface SlashCommand {
  name: string
  description: string
  inputHint?: string
  /** Defaults to `'command'` when omitted. */
  kind?: SlashCommandKind
  /**
   * Set on an agent's command that only adds instructions to the prompt, which the agent takes
   * together with others at the start of one message. Any other command stands alone.
   */
  stackable?: boolean
  /** Alternate invocation names that share this menu row and highlight like `name`. */
  aliases?: readonly string[]
  /**
   * Set when the command is known to be built into the agent itself rather than defined by the
   * user, project, or a plugin. Omitted when unknown so user-defined commands win on ambiguity.
   */
  agentBuiltin?: boolean
  /** Set on Kettu's own commands; an agent's carry none. */
  source?: CommandSource
}

/** Whether a slash entry is a stackable skill rather than an exclusive command. */
export function isSkillCommand(command: Pick<SlashCommand, 'kind'>): boolean {
  return command.kind === 'skill'
}

/** Whether a slash entry is a leading command that stacks with others like it. */
export function isStackableCommand(command: Pick<SlashCommand, 'kind' | 'stackable'>): boolean {
  return command.stackable === true && !isSkillCommand(command)
}

/**
 * Where a command or role Kettu keeps in a file comes from: a plugin, whose `name` qualifies its
 * entries as `name:item`, a Marketplace role listing, or the user's own folder.
 */
export type CommandOrigin =
  | { kind: 'plugin'; id: string; name: string; title: string }
  | { kind: 'marketplace'; listingId: string; handle: string; slug: string; version: string }
  | { kind: 'user' }

/** What qualifies a command's or role's name where two share it: `name:command`. */
export function commandQualifier(origin: CommandOrigin): string {
  if (origin.kind === 'plugin') return origin.name
  if (origin.kind === 'marketplace') return origin.handle || 'market'
  return 'user'
}

/**
 * The qualified invocation name of a Kettu file command: `qualifier:name`, or
 * `qualifier:name#pluginId` when multiple commands share `qualifier:name`.
 */
export function qualifiedCommandName(
  name: string,
  origin: CommandOrigin,
  disambiguate = false,
): string {
  const qualified = `${commandQualifier(origin)}:${name}`
  return disambiguate && origin.kind === 'plugin' && origin.id !== ''
    ? `${qualified}#${origin.id}`
    : qualified
}

/** Parsed components of a typed slash command token (without its leading `/`). */
export interface ParsedCommandInvocation {
  qualifier: string | null
  name: string
  pluginId: string | null
}

/**
 * Splits a slash command token (without its leading `/`) into optional qualifier, command name,
 * and optional disambiguating plugin id (`qualifier:name#pluginId`).
 */
export function parseCommandInvocation(token: string): ParsedCommandInvocation {
  const colon = token.indexOf(':')
  if (colon <= 0) return { qualifier: null, name: token, pluginId: null }
  const qualifier = token.slice(0, colon)
  const rest = token.slice(colon + 1)
  const hash = rest.indexOf('#')
  if (hash > 0 && hash < rest.length - 1) {
    return {
      qualifier,
      name: rest.slice(0, hash),
      pluginId: rest.slice(hash + 1),
    }
  }
  return { qualifier, name: rest, pluginId: null }
}

/** Where a command in the slash list comes from; `kettu` is one the app itself provides. */
export type CommandSource = CommandOrigin | { kind: 'kettu' }

/** A command of Kettu's as the host expanded it: the message the agent got in its place. */
export interface CommandRun {
  /** The command's own name, without any plugin before it. */
  name: string
  origin: CommandOrigin
  sent: string
}

/** What set a compaction off; clients take one they do not know as none. */
export type CompactionTrigger = 'idle' | 'threshold' | 'user'

export type ThreadEntry =
  // `at`: when the message was sent or began, for live messages only; a replay carries no times.
  // `steered`: sent into a running turn rather than as a turn of its own.
  | {
      kind: 'user'
      id: string
      content: UserContent[]
      at?: number
      steered?: boolean
      /** Set for a prompt another session's agent sent. */
      from?: FromSession
      /** Set for a message a paired device sent; the host's own windows send none. */
      device?: FromDevice
      /** Set for a message the owner sent from a Bot's chat channel, such as a Telegram chat. */
      channel?: FromChannel
      /** Set for a message the user wrote in the app of an external Bot's service. */
      external?: FromExternalApp
      /**
       * Set for a message Kettu sent as the answer a card already shows, such as a plan's approval:
       * the agent got it, but it is no bubble and no message of the user's own.
       */
      approval?: true
      /**
       * Set for a message Kettu itself wrote to the agent, such as a workflow step's prompt or
       * reminder: drawn as Kettu's, never as the user's own.
       */
      kettu?: true
      /**
       * The agent's own id for the prompt that started the turn, Claude Code's message uuid or
       * Codex's turn id, which an edit from this message cuts the agent's session at.
       */
      agentRef?: string
      /** What plugins attached to the message before it went to the agent; the text stays as written. */
      attached?: PluginAttached[]
      /** For a side chat's message: up to when it read the main chat, and the turns new since. */
      read?: { at: number; turns?: number }
      /** Plugins changed the text before it went to the agent; `content` is what they made of it. */
      rewritten?: PluginRewritten
      /** Structured metadata for a message that handed over an artifact comment batch. */
      commentBatch?: CommentBatchMessage
      /**
       * Set for a message only shown to the user, which never went to the agent, such as a Bot's
       * report while reports are paused: the agent's replay never sends it, so the host keeps it.
       */
      shown?: true
      quickReply?: UserQuickReply | null
    }
  | {
      kind: 'agent'
      id: string
      markdown: string
      attachments: ContentRef[]
      streaming: boolean
      at?: number
      /** An external Bot's assistant wrote on its own, not in answer to a message. */
      proactive?: true
    }
  | { kind: 'thought'; id: string; markdown: string; streaming: boolean; durationMs?: number }
  | ToolEntry
  | { kind: 'subagent'; id: string; sessionId: string } // a sub-session the agent started here
  // A session the agent started through the session tools, kept across a replay as an artifact's entry is.
  | { kind: 'session_started'; id: string; sessionId: string; after: string | null }
  | { kind: 'session_message'; id: string; senderId: string | null; content: UserContent[] }
  // `updatedAt`: when the agent last set it, for a plan the host saw it set.
  | { kind: 'plan'; id: string; items: PlanItem[]; updatedAt?: number }
  | {
      kind: 'notice'
      id: string
      severity: 'info' | 'warning' | 'error'
      title: string
      description?: string
      // agent_stopped, out_of_credit, turn_failed and protocol_conversion_failed end the turn;
      // reports_paused pauses started session reports; update_resumed and update_resume_blocked
      // record post-update recovery.
      cause?:
        | 'agent_stopped'
        | 'out_of_credit'
        | 'turn_failed'
        | 'protocol_conversion_failed'
        | 'reports_paused'
        | 'update_resumed'
        | 'update_resume_blocked'
        | 'imported_resumable'
        | 'imported_replica'
        | 'workflow_approved'
      model?: string // out_of_credit: the session's model when the turn failed
      // workflow_approved: the version an agent in a Full access session approved itself.
      workflow?: ApprovedWorkflowNotice
      // The agent's entry before it, to put it back after a replay: set on the notices Kettu
      // adds itself, never on an agent's, which its replay sends again.
      after?: string | null
      // Structured metadata for an agent configuration warning; optional so older clients still
      // render `title` and `description` cleanly.
      configWarning?: ConfigWarningDetail
      /** A model gateway refused the turn, so its key is to check; a null id is the agent's own. */
      providerKey?: { providerId: string | null }
      /** True when the user permanently dismissed a recovered `turn_failed` notice. */
      dismissed?: boolean
      /** The user restarted the session here: a small line, its description how the tools differ. */
      restarted?: true
      /** Legacy persisted marker from a background-resumed round: hidden from display, kept for round boundaries. */
      backgroundEnded?: true
      /** The session's model provider changed here, null for the agent's own sign-in: a small line. */
      runsOn?: { providerId: string | null }
      /** An external Bot waits for an answer it takes only in its service's own app. */
      answerThere?: FromExternalApp
    }
  | {
      kind: 'compaction'
      id: string
      status: 'in_progress' | 'completed' | 'failed' | 'cancelled'
      summary: string
      /**
       * What set it off: Kettu while the session was idle (`idle`), Kettu after a turn reached the
       * configured context threshold (`threshold`), or the user's own command (`user`). Absent when
       * none is known, as in older threads and for one the agent ran on its own.
       */
      trigger?: CompactionTrigger
    }
  | {
      kind: 'turn_end'
      id: string
      stopReason: StopReason
      durationMs: number
      after?: string | null // the agent's entry before it, to put it back after a replay
      used?: number // the context in tokens as the turn ended, which an edit after it goes back to
      usage?: TurnUsage // per-model token and cost breakdown for this turn
      /** Model id that answered this turn, when known. */
      model?: string
      /** Third-party provider id that answered this turn, when applicable. */
      providerId?: string
      /** Agent id that answered this turn, when recorded. */
      agentId?: AgentId
    }
  | TakeoverEntry // Kettu's own record of another agent taking the session over
  | GitEntry // Kettu's own observation of the repository, see the git design
  | ArtifactEntry // Kettu's own record of a write to the artifacts service
  | BrowserOriginEntry // Kettu's own record of a new site's request and answer
  | ControlAskEntry // Kettu's own record of a step an agent asked the user to do, and its end
  | ControlNoteEntry // Kettu's own record of the user taking a surface over and handing it back
  | DeviceAccessEntry // Kettu's own record of an agent asking for a mobile device
  | SurfaceAccessEntry // Kettu's own record of an agent asking for a terminal the user opened
  | ComputerAppEntry // Kettu's own record of a session's first use of an app, and the answer
  | ComputerSetupEntry // Kettu's own record of the setup a first call waited on, and its end
  | FileAccessEntry // macOS file access request card (tool-initiated) or fallback hint card
  | ProjectMcpEntry // Kettu's own record of a folder's MCP servers held for the user, and the answer
  | ProjectHooksEntry // Kettu's own record of a folder's hooks held for the user, and the answer
  | ProblemReportEntry // Kettu's own record of a problem report an agent drafted, and its outcome
  | MemoryWriteEntry // Kettu's own record of an agent's write to Kettu's memory, and its answer
  | MarketPublishEntry // Kettu's own record of a publish to the Kettu Marketplace, and its outcome
  | SettingsChangeEntry // Kettu's own record of an agent's change to Kettu's settings, and its answer
  | RoutineChangeEntry // Kettu's own record of an agent's change to a Routine, and its answer
  | McpChangeEntry // Kettu's own record of an agent adding or switching an MCP server, and its answer
  | ExtensionChangeEntry // Kettu's own record of an agent installing or toggling an extension (plugin, skill, theme)
  | BotChangeEntry // Confirmation card for an agent proposing to create, update or delete a Bot
  | BotTargetAccessEntry // Just-in-time target computer/project authorization card for a Bot
  | BotDispatchEntry // Status card for a local or cross-computer session dispatched by a Bot
  | BotWorkRequestEntry // Escalated approval/question/plan card from a Bot work session in main chat
  | BotHandoffEntry // Inline event row for a normal session handing work off to a Bot via @handle
  | BotChannelReplyEntry // A Bot channel chat's reply back to its chat, or the card it waits on
  | BotReceiptEntry // The jobs one turn of a Bot's chat handed out, one row each
  | BotNoticeEntry // Kettu's note in a Bot's main chat that outside work started a session
  | BotEventEntry // Kettu's line in a Bot's main chat for something the user did to the Bot
  | BotSshAccessEntry // A Bot's ask for an SSH server or to run commands on one, and its answer
  | BotDeliveryEntry // A Bot's code change ready to deliver, and the steps it went through
  | TaskDeliveryEntry // Kettu's own record of a task this session started ending, and what it delivered
  | PluginDenialEntry // Kettu's own record of a plugin denying a permission request
  | PluginApprovalEntry // Kettu's own record of a plugin approving one by the rules the user let it use
  | RemoteDelegationEntry // Kettu's own record of a manual cross-host delegation and its outcome
  | GenUiEntry // In-session interactive Generative UI card rendered by the agent
  | DecisionEntry // Visual option comparison card posted by `request_decision`
  | SshAccessEntry // Managed SSH session lease request card and folded decision row
  | SshExecEntry // Managed SSH command execution approval, canary confirmation and rollout summary
  | SshAlertEntry // Hard security block for SSH host key mismatch or unverified server

/** Source location of a configuration warning reported by an agent (e.g. Codex `config.toml`). */
export interface ConfigWarningSource {
  /** Configuration layer when reported (e.g. `user`, `project`, `system`, `profile`). */
  layer?: string
  /** Path to the configuration file that triggered the warning. */
  path: string
  /** 1-based start line, when the agent reported a range. */
  line?: number
  /** 1-based start column, when the agent reported a range. */
  column?: number
}

/**
 * Structured metadata for a configuration warning notice. Optional on `notice` entries so older
 * desktop, web, and mobile clients still render `title` and `description` cleanly.
 */
export interface ConfigWarningDetail {
  /** Agent harness that emitted the configuration warning. */
  agent: 'codex'
  /**
   * High-level session impact inferred from the warning structure:
   * - `deprecated`: deprecated setting that still takes effect
   * - `ignored`: unrecognized or removed setting ignored by the agent
   * - `invalid`: invalid configuration that fell back to defaults
   */
  impact?: 'deprecated' | 'ignored' | 'invalid'
  /** Concrete config file locations reported by the protocol or structured warning lines. */
  sources?: ConfigWarningSource[]
  /** Optional details reported separately from the warning summary. */
  details?: string
  /** Official configuration documentation link for resolving the warning. */
  docsUrl?: string
}

/**
 * A plugin denied a permission request, which the agent was told. `request` is the command, or the
 * tool's title for any other request; `after`: the agent's entry before it, for a replay.
 */
export interface PluginDenialEntry {
  kind: 'plugin_denial'
  id: string
  pluginId: string
  plugin: string
  request: string
  reason: string
  after: string | null
}

/**
 * Where another agent took the session over: from here on its turns are that agent's. `turns` of
 * the earlier ones went to it in `carried`, as it was given them, and `omitted` were left out for
 * it to read with the history tool. `after`: the agent's entry before it, for a replay.
 */
export interface TakeoverEntry {
  kind: 'takeover'
  id: string
  agentId: AgentId
  turns: number
  omitted: number
  carried: string
  /** The agent was asked to summarize the earlier conversation before carrying on. */
  summarize?: boolean
  /** Display title of the role entered or switched to during this handover. */
  roleTitle?: string
  /** Display title of the role exited during this handover. */
  clearedRoleTitle?: string
  /** The model provider it runs on, null once it left one for its own sign-in; absent without one. */
  provider?: string | null
  /** Structured details for an automatic quota-limit takeover. */
  atLimit?: AtLimitTakeoverDetails
  after: string | null
}

/** `after`: the agent's entry before it, to put it back after a replay; older entries lack it. */
export type GitEntry =
  | {
      kind: 'git'
      id: string
      event: 'commit'
      commits: { oid: string; subject: string }[]
      more: number
      after?: string | null
    }
  | {
      kind: 'git'
      id: string
      event: 'push'
      upstream: string
      count: number
      after?: string | null
    }
  | { kind: 'git'; id: string; event: 'branch'; branch: string; after?: string | null }
  | { kind: 'git'; id: string; event: 'pull_request'; url: string; after?: string | null }

/**
 * A write to the artifacts service, added by the host to the calling session's thread. Writes to
 * one artifact in one turn share an entry; a deletion stands alone.
 */
export interface ArtifactEntry {
  kind: 'artifact'
  id: string
  artifactId: string
  /** As of the latest write it records. */
  title: string
  /** The first write of its turn. */
  action: ArtifactAction
  /** The latest version written in its turn; null for a deletion. */
  version: number | null
  /** How many writes of its turn it records. */
  writes: number
  /** The agent's entry before it, to put it back after a replay. */
  after: string | null
}

export type ArtifactAction = 'create' | 'update' | 'restore' | 'delete'

/**
 * An in-session Generative Interactive UI (GenUI) card created or updated by `render_ui`.
 * Keeps its validated declarative spec, latest interactive state, submission record, and
 * Markdown fallback so all platforms and replays preserve the exact card state.
 */
export interface GenUiEntry {
  kind: 'genui'
  id: string
  format: typeof GENUI_FORMAT
  mode: GenUiMode
  title: string
  interaction: GenUiInteraction
  status: GenUiStatus
  /** Declarative Tier-1 spec when `mode === 'spec'`. */
  spec?: GenUiSpec
  /** Sandboxed Tier-2 inline HTML micro-app when `mode === 'html'`. */
  html?: string
  /** Optional initial viewport height in px (160..680) for `mode === 'html'`. */
  height?: number
  /** Artifact id once promoted via `genui.promote`. */
  artifactId?: string
  state: GenUiState
  initialState?: GenUiState
  submission?: GenUiSubmission
  fallbackMarkdown?: string
  device?: FromDevice
  /** The agent's entry before it, to put it back after a replay. */
  after: string | null
  at?: number
}

/** One option's PNG fallback reference carried on a `DecisionEntry` for older clients and phones. */
export interface DecisionFallbackImage {
  optionId: string
  label: string
  image: ContentRef
}

/**
 * A visual decision card created or versioned by `request_decision`.
 * Stores copied images/HTML in session blobs and keeps a Markdown + PNG fallback for older clients.
 */
export interface DecisionEntry {
  kind: 'decision'
  id: string
  format: typeof DECISION_FORMAT
  /** Starts at 1 and increments whenever the agent posts a revised version under the same id. */
  version: number
  title: string
  context: string
  options: DecisionOption[]
  compare: DecisionCompareMode
  /** True only while a `wait: true` call is actively waiting on this card. */
  blocking: boolean
  status: DecisionStatus
  answer: DecisionAnswer | null
  /** Earlier versions of this card, oldest first. */
  history?: DecisionSnapshot[]
  /** Markdown fallback for older clients and mobile devices. */
  fallbackMarkdown: string
  /** Rendered PNG/image references per option for older clients and mobile devices. */
  fallbackImages?: DecisionFallbackImage[]
  /** The agent's entry before it, to put it back after a replay. */
  after: string | null
  at: number
}

/**
 * An agent's page asked to open a new site. `decision` is null while it waits for the user, then
 * the answer they gave, `timeout` when none came.
 */
export interface BrowserOriginEntry {
  kind: 'browser_origin'
  id: string
  /** The id the asking page's main gave the request, which its pane's bar answers too. */
  requestId: number
  origin: string
  decision: BrowserOriginAnswer | null
  /** Set when a paired device gave the answer; the host's own windows give none. */
  device?: FromDevice
  /** The agent's entry before it, to put it back after a replay. */
  after: string | null
}

/**
 * An agent asked the user to do a step on a surface it uses that only a person can do: sign in,
 * enter a code, pass a check. `outcome` is null while it waits, then Done or Skip, or `ended` when
 * the turn ended first.
 */
export interface ControlAskEntry {
  kind: 'control_ask'
  id: string
  surface: ControlSurface
  step: ControlStep
  /** Where: the page's site, a device's name; null when the host did not know it. */
  target: string | null
  /** The agent's words for why. */
  reason: string
  outcome: ControlOutcome | 'ended' | null
  /** Set when a paired device gave the answer; the host's own windows give none. */
  device?: FromDevice
  /** The agent's entry before it, to put it back after a replay. */
  after: string | null
}

/**
 * The user took a surface over during the turn: `handed_back` once they handed it back after
 * `durationMs`; `paused` when their own click or key in `app`, the app the agent used, took it.
 */
export type ControlNoteEntry = {
  kind: 'control_note'
  id: string
  surface: ControlSurface
  /** The agent's entry before it, to put it back after a replay. */
  after: string | null
} & (
  | { event: 'handed_back'; durationMs: number }
  | { event: 'paused'; app: string }
  /** The agent started using a terminal the user opened, which Full access lets it without asking. */
  | { event: 'used'; name: string }
)

/**
 * An agent asked to read or operate a mobile device for the first time in its session. `decision`
 * is null while it waits for the user, then the answer, `timeout` when none came.
 */
export interface DeviceAccessEntry {
  kind: 'device_access'
  id: string
  deviceId: string
  deviceName: string
  decision: DeviceAccessAnswer | null
  /** When an unanswered request counts as denied, in the host's milliseconds. */
  expiresAt?: number
  /** The user took the session's allow back, so the agent's next use of the device asks again. */
  revoked?: true
  /** Set when a paired device gave the answer; the host's own windows give none. */
  device?: FromDevice
  /** The agent's entry before it, to put it back after a replay. */
  after: string | null
}

/** 浏览器本地文件上传审批卡片中的单个文件元数据。 */
export interface SurfaceAccessUploadFile {
  path: string
  name: string
  size: number
}

/** 浏览器本地文件上传审批卡片携带的目标 URL 与本机文件清单。 */
export interface SurfaceAccessBrowserUpload {
  url: string
  files: SurfaceAccessUploadFile[]
}

/**
 * An agent asked to use a terminal the user opened in its session. `decision` is null while it
 * waits for the user, then the answer, `timeout` when none came.
 */
export interface SurfaceAccessEntry {
  kind: 'surface_access'
  id: string
  surface: 'terminal' | 'browser'
  /** The terminal's or the browser tab's id, and its name or page title when the agent asked. */
  targetId: string
  targetName: string
  /** The session planned when it asked, so the agent would only read it. */
  readOnly?: true
  /** The user let agents type passwords when it asked, so the terminal's are not theirs alone. */
  passwords?: true
  /** It asked to give the terminal this name, which an allow does this once, and nothing else. */
  rename?: string
  /** 为 true 时表示本次审批为跨 Profile 切换外部浏览器目标，而非访问单个用户标签页。 */
  browserTarget?: true
  /** 存在时表示本次审批为向浏览器页面上传本机文件，展示目标 URL 与文件清单。 */
  browserUpload?: SurfaceAccessBrowserUpload
  decision: SurfaceAccessAnswer | null
  /** When an unanswered request counts as denied, in the host's milliseconds. */
  expiresAt?: number
  /** The user took the allow back, so the agent's next use asks again. */
  revoked?: true
  /** Set when a paired device gave the answer; the host's own windows give none. */
  device?: FromDevice
  /** The agent's entry before it, to put it back after a replay. */
  after: string | null
}

/**
 * An agent asked to read or drive a desktop app for the first time in the session. `decision` is
 * null while it waits for the user, then the answer they gave, `timeout` when none came.
 */
export interface ComputerAppEntry {
  kind: 'computer_app'
  id: string
  /** The host's id for the request, which the card's answer names. */
  requestId: number
  /** The app's identity, which an Always allow is kept under, and its name. */
  appId: string
  appName: string
  /** Full executable path reported by the driver (shown on Windows/Linux to distinguish apps). */
  appPath?: string
  decision: ComputerAppAnswer | null
  /** Set when a paired device gave the answer; the host's own windows give none. */
  device?: FromDevice
  /** Set when escalated from a local `bot_work` session into its Bot's main conversation. */
  workSessionId?: string
  workSessionTitle?: string
  /** The agent's entry before it, to put it back after a replay. */
  after: string | null
}

/**
 * An agent's call found computer use off or a macOS permission missing, and waits while the user
 * sets it up. `outcome` is null while it waits, then how it ended.
 */
export interface ComputerSetupEntry {
  kind: 'computer_setup'
  id: string
  /** The host's id for the setup, which Not now names. */
  requestId: number
  /** The steps missing when the call came, in the order the card explains them. */
  steps: ComputerSetupStep[]
  /** Those done since. */
  done: ComputerSetupStep[]
  outcome: ComputerSetupOutcome | null
  /** Set when a paired device said Not now; the host's own windows give none. */
  device?: FromDevice
  /** Set when escalated from a local `bot_work` session into its Bot's main conversation. */
  workSessionId?: string
  workSessionTitle?: string
  /** The agent's entry before it, to put it back after a replay. */
  after: string | null
}

/**
 * macOS file access permission card: either a blocking `request_file_access` MCP call (`tool`)
 * waiting for the user, or a non-blocking turn-end hint card (`fallback`) when an agent hit EPERM
 * on a protected path without calling the tool.
 */
export interface FileAccessEntry {
  kind: 'file_access'
  id: string
  source: 'tool' | 'fallback'
  /** Host wait id for blocking tool calls; 0 for non-blocking fallback cards. */
  requestId: number
  paths: string[]
  access: FileAccessMode
  reason: string
  /** True when any requested path is a directory (hides the single-file option). */
  hasDirectory: boolean
  outcome: FileAccessOutcome | null
  /** Read-only session attachment copies created when the user chose "Allow only this file". */
  copied?: FileAccessCopiedFile[]
  /** True when Full Disk Access took effect after reopening Kettu. */
  reopened?: boolean
  /** True when the user dismissed a non-blocking fallback hint card. */
  dismissed?: boolean
  /** Set when a paired device answered Not now; the host's own windows give none. */
  device?: FromDevice
  /** The agent's entry before it, to put it back after a replay. */
  after: string | null
}

/** Which of a folder's own MCP servers the user lets start: these, every one of the folder's, none. */
export type ProjectMcpDecision = 'use' | 'all' | 'skip'

/** `timeout` when the session left memory before an answer came. */
export type ProjectMcpAnswer = ProjectMcpDecision | 'timeout'

/** A server a folder's own MCP config declares: its name and the command or URL it runs on. */
export interface DeclaredMcpServer {
  name: string
  target: string
}

/**
 * Something other than an MCP server that a folder's own settings make an agent's harness run or
 * change: a hook, plugin or command by what it runs, an environment variable by its name alone,
 * never its value, a provider by its address, or another setting by its key.
 */
export interface DeclaredItem {
  kind: 'hook' | 'plugin' | 'command' | 'env' | 'provider' | 'setting'
  target: string
}

/**
 * The folder's own config declares servers, or settings of the session's harness, the user has not
 * answered for, which do not start or apply until they do. `items` and `files` (the folder's files
 * they come from, relative to it) are set on a card that asks for a folder's settings as a whole;
 * one without them asks for MCP servers alone. `decision` is null while it waits, then the answer,
 * `timeout` when none came.
 */
export interface ProjectMcpEntry {
  kind: 'project_mcp'
  id: string
  servers: DeclaredMcpServer[]
  items?: DeclaredItem[]
  files?: string[]
  /** The servers the session's harness runs itself once allowed, which Kettu does not run. */
  selfRun?: string[]
  /** The card asks only whether the folder's instruction files, such as `AGENTS.md`, may load. */
  instructions?: boolean
  /** The card asks whether the harness may trust the folder, which may declare nothing at all. */
  folderTrust?: boolean
  /** Only names what the harness runs anyway, with nothing to answer. */
  notice?: true
  decision: ProjectMcpAnswer | null
  /** Set when a paired device gave the answer; the host's own windows give none. */
  device?: FromDevice
  /** The agent's entry before it, to put it back after a replay. */
  after: string | null
}

/**
 * Whether a folder's own Claude Code hooks may run: these ones (a changed or added hook asks
 * again), every one of the folder's, later ones too, or none.
 */
export type ProjectHooksDecision = 'use' | 'all' | 'skip'

/** `timeout` when the session left memory before an answer came. */
export type ProjectHooksAnswer = ProjectHooksDecision | 'timeout'

/**
 * A hook a folder's own settings declare: the event it runs on and the command or URL it runs; or
 * `env` and the names, never the values, of the variables they set.
 */
export interface DeclaredHook {
  event: string
  target: string
}

/**
 * The folder's own settings declare hooks the user has not allowed, which the agent does not run
 * until they do. `decision` is null while it waits, then the answer, `timeout` when none came.
 */
export interface ProjectHooksEntry {
  kind: 'project_hooks'
  id: string
  hooks: DeclaredHook[]
  decision: ProjectHooksAnswer | null
  /** Set when a paired device gave the answer; the host's own windows give none. */
  device?: FromDevice
  /** The agent's entry before it, to put it back after a replay. */
  after: string | null
}

/** What became of a drafted problem report: submitted with its id, saved as a zip, or not sent. */
export type ProblemReportOutcome =
  { kind: 'sent'; reportId: string } | { kind: 'saved' } | { kind: 'skipped' }

/**
 * A problem report the agent drafted for Kettu, which waits for the user to send it: nothing leaves
 * the computer before they do. `outcome` is null until they answer.
 */
export interface ProblemReportEntry {
  kind: 'problem_report'
  id: string
  title: string
  details: string
  error: string | null
  /** When the agent drafted it, in Unix milliseconds, for the daily limit. */
  at: number
  outcome: ProblemReportOutcome | null
  /** Set when a paired device gave the answer; the host's own windows give none. */
  device?: FromDevice
  /** The agent's entry before it, to put it back after a replay. */
  after: string | null
}

/** A file of a new version against the current one; lines are null where they were not counted. */
export interface MarketPublishChange {
  path: string
  status: 'added' | 'changed' | 'removed'
  added: number | null
  removed: number | null
}

/**
 * What became of a publish or an unlisting: on its way after the user's answer, done, refused by
 * the service, or not done: Not now, no answer within the wait, the turn ending first, or Kettu
 * stopping before the service answered. A publish not done is kept as a draft.
 */
export type MarketPublishOutcome =
  | { kind: 'publishing' | 'unlisting' | 'deleting' }
  // `held`: the service stored the version and lists it only after a review.
  | {
      kind: 'published'
      listingId: string
      handle: string
      version: string
      held?: true
      holdReason?: VersionHoldReason
      findings?: VersionFinding[]
    }
  | { kind: 'unlisted' | 'deleted' }
  | { kind: 'failed'; message: string; problems: MarketProblem[] }
  | { kind: 'later' | 'expired' | 'ended' | 'interrupted' }

/**
 * An agent asked to publish a folder to the Kettu Marketplace, as a new listing or a new version
 * of one, to unlist one, or to delete a private listing; nothing goes to the service before the
 * user answers. `outcome` is null while it waits.
 */
export interface MarketPublishEntry {
  kind: 'market_publish'
  id: string
  action: 'publish' | 'unlist' | 'delete'
  item: {
    name: string
    slug: string
    kind: PublishKind
    harness: PublishHarness | null
    description: string
  }
  /** The listing it is a new version of, or the one to unlist; null for a new listing. */
  listingId: string | null
  /** The version to publish, and the listing's current one before it. */
  version: string | null
  previous: string | null
  /** How many people have the listing. */
  installs: number
  /** Who sees it: proposed for a new listing, the listing's own for the others. */
  visibility: ListingVisibility
  /** The agent's notes for the version; once answered, the ones the user sent. */
  notes: string | null
  /** Ids of the listing's feedback the agent says this version settles. */
  fixes?: string[]
  adds: PublishAdds[]
  /** What the install runs: commands and servers' command lines or URLs. */
  runs: string[]
  /** The file Kettu read what it is from, such as `SKILL.md`. */
  manifest: string | null
  /** Where the folder is, from the session's folder or with `~` for the home folder. */
  folder: string
  /** The folder's full path on the host, which the publish page opens; absent on older cards. */
  path?: string
  files: { path: string; size: number }[]
  bytes: number
  /** A new version's files against the current one; null when they could not be compared. */
  changes: MarketPublishChange[] | null
  /**
   * The publisher name a first publish suggests; null once the account has one. `set` means a
   * session with full access published without asking, and this name became the account's.
   */
  publisher: { suggested: string; set?: true } | null
  /** A workflow's flowchart, as its `workflow.yaml` reads; absent for the other kinds. */
  workflow?: Workflow
  /** Minimum Kettu version required to read/run this version (e.g. `0.1.109`), when higher than baseline. */
  minKettuVersion?: string
  /**
   * A Kettu plugin's script, if it has one, with the permissions it declares, and what an install
   * would leave out of the package; absent for the other kinds.
   */
  plugin?: {
    script: { entry: string; api: number } | null
    permissions: string[]
    notes: string[]
  }
  /** Theme package verification metadata for the publish wizard; absent for non-theme kinds. */
  theme?: PublishThemeCheckSummary
  /** A plugin Kettu made from a Claude Code or Codex plugin: what came over and what did not. */
  converted?: PluginConversion
  /**
   * The task whose workflow this generalizes, when its agent says so: whether the steps and arrows
   * stayed, the agent's sentence on what it changed, and both files to compare.
   */
  fromTask?: {
    taskId: string
    title: string
    sameFlow: boolean
    changes: string | null
    before: string
    after: string
  }
  /** When an unanswered card counts as put off, in the host's milliseconds. */
  expiresAt: number
  /**
   * Done without asking, because the session had full access when the agent called the tool:
   * a record of what was done, never a card waiting for an answer.
   */
  auto?: true
  outcome: MarketPublishOutcome | null
  /** Set when a paired device gave the answer; the host's own windows give none. */
  device?: FromDevice
  /** The agent's entry before it, to put it back after a replay. */
  after: string | null
}

/**
 * A task started from this session's suggestion card ended: what it delivered, as it stood then.
 * It waits for no answer. `written` names the agent that wrote the task's workflow for it, which
 * offers Save and Publish once the task is done; `publishAsked` is when the user last asked the
 * session's agent to publish that workflow.
 */
export interface TaskDeliveryEntry {
  kind: 'task_delivery'
  id: string
  taskId: string
  title: string
  status: 'done' | 'dropped' | 'cancelled'
  /** The steps that ran, and how long the task took from its start. */
  steps: number
  durationMs: number
  deliverables: TaskDeliverable[]
  /** What came out of it, in one or two sentences; absent without any and from older hosts. */
  result?: string
  written: { agentId: AgentId } | null
  publishAsked?: number
  /** The agent's entry before it, to put it back after a replay. */
  after: string | null
}

/** Phase of a manual cross-host delegation record stored in the origin session's thread. */
export type RemoteDelegationPhase = 'started' | 'report'

/** Outcome reported back from a delegated session running on another paired computer. */
export type RemoteDelegationOutcome = 'completed' | 'stopped' | 'failed'

/**
 * Kettu's own record of a user-initiated cross-host delegation from this session to another
 * paired computer: written once when the target session starts (`phase: 'started'`) and once when
 * its delegated run finishes or fails (`phase: 'report'`).
 */
export interface RemoteDelegationEntry {
  kind: 'remote_delegation'
  id: string
  /** Shared id linking the `'started'` notice and its `'report'` outcome in this thread. */
  delegationId: string
  phase: RemoteDelegationPhase
  /** Target computer id in the origin host's perspective, or null when targeting the origin host itself. */
  targetHostId: string | null
  targetHostName: string
  targetHostPlatform?: string
  targetSessionId: string
  /** Unqualified project path on the target computer, or null for No project (scratch). */
  targetProjectPath: string | null
  /** Project display name at delegation time, or null for No project. */
  targetProjectName: string | null
  targetAgentId: AgentId
  targetAgentName: string
  /** Target session title as known when recorded. */
  targetTitle: string
  /** Short preview of the confirmed task text (set on `'started'`). */
  promptPreview?: string
  /** Final outcome of the remote run (set on `'report'`). */
  outcome?: RemoteDelegationOutcome
  /** Concise summary extracted from the remote reply when available (set on `'report'`). */
  summary?: string
  /** Error or cancellation detail when the remote run failed or stopped (set on `'report'`). */
  error?: string
  /** Epoch ms when the delegation started or settled. */
  at: number
  /** The agent's entry before it, to put it back after a replay. */
  after: string | null
}

/** One row an agent's change sets, as its card and line show it, in the host's words when asked. */
export interface SettingChangeItem {
  /** The row as the settings tools name it, such as `appearance.color-mode`. */
  id: string
  /** Its section and group, as "Appearance › Theme", then its name. */
  place: string
  name: string
  from: { value: SettingScalar; text: string }
  to: { value: SettingScalar; text: string }
  /** What an always-asking row opens up, said on the card. */
  warning?: string
  /**
   * Where View in Settings opens: the section, an agent's or harness's page, and the row; for a
   * plugin's setting, `marketplace` and the plugin's page there. Lines written before have
   * `plugins` for those.
   */
  section: CatalogSection
  item: string | null
  row: string
}

/**
 * What became of a change: made (and later undone, or changed again since, which takes its undo
 * away), not made because the user said Don't change, nobody answered in time or the turn ended
 * first, or refused when it was applied.
 */
export type SettingsChangeOutcome =
  | { kind: 'changed'; undone?: true; stale?: true }
  | { kind: 'declined' | 'expired' | 'ended' }
  | { kind: 'failed'; message: string }

/**
 * An agent's change to Kettu's settings through `change_settings`: a card while it waits for the
 * user (`outcome` null), or, when Full access made it without asking, only the line it leaves.
 */
export interface SettingsChangeEntry {
  kind: 'settings_change'
  id: string
  items: SettingChangeItem[]
  /** It waited for the user in a card; false when Full access changed it without asking. */
  asked: boolean
  /** When an unanswered card counts as declined, in the host's milliseconds; null when not asked. */
  expiresAt: number | null
  outcome: SettingsChangeOutcome | null
  /** Set when a paired device gave the answer; the host's own windows give none. */
  device?: FromDevice
  /** The agent's entry before it, to put it back after a replay. */
  after: string | null
}

/** What an agent asks to do to a Routine through Kettu's Routine tools. */
export type RoutineAction = 'create' | 'update' | 'delete' | 'run'

/** A Routine's settings as its card shows them, with the model and effort by their names. */
export interface RoutineCardFields {
  name: string
  prompt: string
  schedule: Schedule
  /** Null for the Routine's own folder (or the owning Bot's workspace when `botId` is set). */
  projectPath: string | null
  /** 允许定时任务在项目目录外只读与搜索的额外文件夹路径。 */
  readRoots?: string[]
  /** Owning Bot ID when bound to a Bot; null or omitted for standalone routines. */
  botId?: string | null
  /** Owning Bot display name snapshot for confirmation cards. */
  botName?: string | null
  /** Owning Bot handle snapshot (without leading @) for confirmation cards. */
  botHandle?: string | null
  agentId: AgentId
  /** The model's and effort's names in the agent's menus; null for the agent's own. */
  model: string | null
  effort: string | null
  scope: PermissionScope
  permissionMode?: WorkflowPermissionMode | null
  allowSubsessions?: boolean
  reportPolicy?: RoutineReportPolicy
  timeLimitMinutes: TimeLimitMinutes
  enabled: boolean
}

/**
 * What became of a Routine card: done, with the Routine it made or acted on; not done because the
 * user declined, nobody answered in time or the turn ended first; or refused when it was applied.
 */
export type RoutineChangeOutcome =
  | { kind: 'done'; routineId: string }
  | { kind: 'declined' | 'expired' | 'ended' }
  | { kind: 'failed'; message: string }

/**
 * An agent's creation, change, deletion or run of a Routine: a card while it waits for the user
 * (`outcome` null), then the line it leaves; Full access and Auto leave only the line.
 */
export interface RoutineChangeEntry {
  kind: 'routine_change'
  id: string
  action: RoutineAction
  /** The Routine it acts on; null for a new one. */
  routineId: string | null
  /** The Routine as it is to be: made, changed, deleted or run. */
  routine: RoutineCardFields
  /** For a change, the Routine as it was, so the card lists only what differs; else null. */
  before: RoutineCardFields | null
  /** For a deletion, the run sessions deleted with it; else null. */
  sessions: number | null
  /** The turn that asks, when it is not the owner's own, with the level it leaves the runs. */
  hold?: RoutineHold
  /** When an unanswered card counts as declined, in the host's milliseconds. */
  expiresAt: number
  outcome: RoutineChangeOutcome | null
  /** Set when a paired device gave the answer; the host's own windows give none. */
  device?: FromDevice
  /** The agent's entry before it, to put it back after a replay. */
  after: string | null
}

/**
 * An environment variable or header of a server an agent adds, by its name: a reference to the
 * environment such as `${GITHUB_TOKEN}`, one the user fills in on the server's page, or a fixed
 * value the catalog set, which is never shown.
 */
export type McpAddValue =
  | { name: string; state: 'reference'; reference: string }
  | { name: string; state: 'unset' | 'fixed' }

/** A server an agent adds, as its card shows it; it holds no key's value. */
export interface McpAddServer {
  /** The id it gets in the library. */
  serverId: string
  name: string
  title: string
  type: 'stdio' | 'http'
  /** A remote server's transport; null for a command. */
  transport: 'streamable-http' | 'sse' | null
  /** The program and its arguments, or the remote server's address, with what reads as a key masked. */
  target: string
  /** A remote server Kettu signs in to with OAuth; null when the address could not be asked. */
  oauth: boolean | null
  values: McpAddValue[]
  agents: 'all' | AgentId[]
}

/** One switch an agent asks to turn, with the server's title as the card shows it. */
export interface McpSwitchItem {
  serverId: string
  title: string
  target: McpSwitchTarget
  from: boolean
  to: boolean
}

/** What the check after an added server found, as the line under it says. */
export type McpCheckSummary =
  | { state: 'connected'; tools: number }
  | { state: 'needs-sign-in' | 'project-only' }
  | { state: 'error'; reason: string }

/**
 * What became of an MCP card: done (a switch later undone, or changed again since, which takes its
 * Undo away; an added server with what its check found once it ends), not done because the user
 * declined, nobody answered in time or the turn ended first, or refused when it was applied.
 */
export type McpChangeOutcome =
  | { kind: 'done'; check?: McpCheckSummary; undone?: true; stale?: true }
  | { kind: 'declined' | 'expired' | 'ended' }
  | { kind: 'failed'; message: string }

/**
 * An agent's addition of a server to Kettu's MCP library, or its switches of library servers: a
 * card while it waits for the user (`outcome` null), or directly the line it leaves when an
 * interactive session applies a library switch without asking. Adding a server always asks.
 */
export interface McpChangeEntry {
  kind: 'mcp_change'
  id: string
  action: 'add' | 'switch'
  /** For an addition, the server; else null. */
  server: McpAddServer | null
  /** For switches, each switch, made all together or not at all; else empty. */
  items: McpSwitchItem[]
  /** What the switches did, set once they are made, for Undo; else null. */
  restore: McpRestore[] | null
  /** Set when the server is for this Bot alone. */
  bot?: BotToolReceipt
  /** When an unanswered card counts as declined, in the host's milliseconds. */
  expiresAt: number
  outcome: McpChangeOutcome | null
  /** Set when a paired device gave the answer; the host's own windows give none. */
  device?: FromDevice
  /** The agent's entry before it, to put it back after a replay. */
  after: string | null
}

/** Extension kinds manageable by built-in Marketplace extension tools. */
export type ExtensionKind = 'plugin' | 'skill' | 'theme' | 'bot-template' | 'role'
export type ExtensionTrust = 'official' | 'verified' | 'community' | 'private' | 'external'
export type ExtensionRiskLevel = 'low' | 'caution' | 'high'

/** Preview of a plugin, skill, or theme an agent asks to install or just installed. */
export interface ExtensionInstallPreview {
  kind: ExtensionKind
  /** Installed id once installed (pluginId, skill id, or theme id); null before confirmation. */
  installedId: string | null
  /** Marketplace listing id (or catalog skill id); null for external GitHub/local sources. */
  listingId: string | null
  name: string
  title: string
  /** Publisher handle or display name; null when unattributed. */
  publisher: string | null
  trust: ExtensionTrust
  sourceKind: 'kettu' | 'catalog' | 'github' | 'local'
  /** Human-readable origin label (e.g. `@kettu-labs/foo`, `github.com/a/b`, `/path/to/dir`). */
  sourceLabel: string
  risk: ExtensionRiskLevel
  /** Theme-only: whether to activate immediately on install. */
  activate?: boolean
  /** Skill-only: target agents (`'all'` or explicit agent ids). */
  agents?: 'all' | AgentId[]
  /** Plugin runtime tier (1 content-only, 2 sandbox script, 3 native binary). */
  runtimeTier?: 1 | 2 | 3
  counts?: {
    skills?: number
    servers?: number
    commands?: number
    roles?: number
    workflows?: number
    themes?: number
    templates?: number
  }
  servers?: { name: string; type: 'stdio' | 'streamable-http' | 'sse'; runs: string }[]
  hasScript?: boolean
  permissions?: { permission: string; risk: 'normal' | 'caution' | 'high' }[]
  hasHooks?: boolean
  /** What a skill's `allowed-tools`, or a plugin's skills and commands, allow without asking. */
  allowedTools?: string[]
  /** Short plain-text preview of a Bot template or role template's instructions. */
  rolePreview?: string
  /** Recommended skills and MCP servers declared by a Bot template or role template. */
  suggestedTools?: { skills?: string[]; mcp?: string[] }
}

/** One atomic change item inside `switch_extension`. */
export interface ExtensionSwitchItem {
  kind: ExtensionKind
  id: string
  title: string
  field: 'enabled' | 'agents' | 'theme'
  from: string | boolean
  to: string | boolean
}

/** Snapshot recorded after `install_extension` or `switch_extension` for one-click Undo. */
export type ExtensionRestore =
  | { kind: 'uninstall_plugin'; pluginId: string; installedAt: number }
  | { kind: 'uninstall_skill'; skillId: string; skillName: string; agents: 'all' | AgentId[] }
  | { kind: 'uninstall_theme'; themeId: string; previousThemeId: string | null }
  | { kind: 'remove_bot_template'; templateId: string }
  | { kind: 'uninstall_role'; roleId: string }
  | { kind: 'role_enabled'; roleId: string; from: boolean; to: boolean }
  | { kind: 'plugin_enabled'; pluginId: string; from: boolean; to: boolean }
  | { kind: 'plugin_agents'; pluginId: string; from: 'all' | AgentId[]; to: 'all' | AgentId[] }
  | { kind: 'skill_enabled'; skillId: string; from: boolean; to: boolean }
  | { kind: 'skill_agents'; skillId: string; from: 'all' | AgentId[]; to: 'all' | AgentId[] }
  | { kind: 'builtin_skill_enabled'; skillName: string; from: boolean; to: boolean }
  | { kind: 'theme_active'; from: string; to: string }

/** What became of an extension install or switch entry. */
export type ExtensionChangeOutcome =
  | { kind: 'done'; needsSetup?: string[]; undone?: true; stale?: true }
  | { kind: 'declined' | 'expired' | 'ended' }
  | { kind: 'failed'; message: string }

/**
 * An agent's installation or toggle of a Marketplace extension (plugin, skill, or theme): a card
 * while waiting for user approval (`outcome` null), or a settled inline receipt with Open & Undo.
 */
export interface ExtensionChangeEntry {
  kind: 'extension_change'
  id: string
  action: 'install' | 'switch'
  /** For an install, the extension preview; else null. */
  install: ExtensionInstallPreview | null
  /** For switches, each atomic change; else empty. */
  items: ExtensionSwitchItem[]
  /** Undo snapshot recorded once applied; else null. */
  restore: ExtensionRestore[] | null
  /** Set when the skill is for this Bot alone. */
  bot?: BotToolReceipt
  /** When an unanswered card counts as declined, in the host's milliseconds. */
  expiresAt: number
  outcome: ExtensionChangeOutcome | null
  device?: FromDevice
  after: string | null
}

/** Confirmation card proposed by an agent to create, update, or delete a Bot or edit ROLE.md. */
export interface BotChangeEntry {
  kind: 'bot_change'
  id: string
  action: BotChangeAction
  /** Target Bot ID; null when proposing a new Bot. */
  botId: string | null
  /** Snapshot of the proposed Bot fields. */
  bot: BotCardFields
  /** Snapshot prior to modification or deletion for diff display. */
  before: BotCardFields | null
  /** Number of historical work sessions owned by the Bot (delete action only). */
  sessions: number | null
  /** Proposing Bot or session snapshot; update and delete carry only the proposing Bot. */
  proposer?: BotProposerInfo
  /** Expiry timestamp (ms) after which an unanswered card auto-declines. */
  expiresAt: number
  outcome: BotChangeOutcome | null
  device?: FromDevice
  after: string | null
}

/** Just-in-time authorization card when a Bot asks to access an unassigned computer or project. */
export interface BotTargetAccessEntry {
  kind: 'bot_target_access'
  id: string
  botId: string
  botName: string
  botHandle: string
  hostId: string | null
  hostName: string
  platform: Platform
  online: boolean
  /** True when adding a project on a computer already authorized in selected_projects mode. */
  alreadyAuthorizedHost: boolean
  requestedProjectPath: string | null
  requestedProjectName: string | null
  /** The requested path is a plain folder, not a registered project; the grant is that folder. */
  requestedFolder?: boolean
  /** True when the card specifically proposes registering an unregistered local folder as a sidebar project. */
  registerProjectOnly?: true
  /** True when the card specifically proposes unregistering one or more local sidebar projects. */
  unregisterProjectOnly?: true
  /**
   * Present when the requested registered project already has an exact same-path permanent `folder`
   * grant on this host (for example, a paired remote directory later registered as a project),
   * carrying that folder grant's level so the card can offer one-click migration to a project grant.
   */
  existingFolderGrantLevel?: BotGrantLevel
  /** Registered projects on the target computer loaded by Home Host for local UI picking only. */
  availableProjects: { path: string; name: string }[]
  /** Project paths already authorized on this computer prior to this request. */
  existingProjects: string[]
  reason: string
  /** Level the work asks for; the user may allow it or a lower one. Read-only when absent. */
  level?: BotGrantLevel
  /** Present when the card asks instead whether another Bot may be handed this job. */
  handoff?: BotHandoffAsk
  expiresAt: number
  outcome: BotTargetAccessOutcome | null
  device?: FromDevice
  after: string | null
}

export type {
  BotChangeAction,
  BotChangeOutcome,
  BotCardFields,
  BotSessionRef,
  BotTargetAccessDecision,
  BotTargetAccessOutcome,
} from './bots'

/** Dispatch card inside a Bot's main conversation tracking a local or cross-computer session. */
export interface BotDispatchEntry {
  kind: 'bot_dispatch'
  id: string
  requestId: string
  botId: string
  title: string
  targetHostId: string | null
  targetHostName: string
  targetPlatform: Platform
  projectPath: string
  projectName: string
  agentId: AgentId
  model: string | null
  branch: string | null
  scope: PermissionScope
  sessionId: string | null
  status: BotRequestStatus
  /** Trigger source kind (e.g. main, telegram, feishu, github, routine). */
  sourceKind?: import('./bots').BotRequestSourceKind
  /** Human-readable external source label (e.g. repo/issue or chat title). */
  sourceLabel?: string | null
  /** Timestamp when the result was posted back to the external channel. */
  repliedAt?: number | null
  summary: string | null
  error: string | null
  after: string | null
}

/**
 * Escalated work-session request (permission, question, plan review, or elicitation) shown inside
 * the owning Bot's main chat so the user answers there and Kettu forwards the answer back.
 */
export interface BotWorkRequestEntry {
  kind: 'bot_work_request'
  id: string
  workSessionId: string
  workSessionTitle: string
  workAgentId: AgentId
  workHostId: string | null
  workHostName: string | null
  toolTitle: string
  toolKind: ToolKind
  locations: { path: string; line?: number }[]
  rawInput?: string
  permission: PendingPermission | null
  permissionResult: ToolEntry['permissionResult']
  reason?: string
  after: string | null
}

/**
 * A reply a Bot's channel chat sends back to its chat: once sent or kept, a line in the thread; while
 * a group's reply waits for the owner, a card to send it, change the copy sent, or keep it in Kettu.
 */
export interface BotChannelReplyEntry {
  kind: 'bot_channel_reply'
  id: string
  botId: string
  /** The reply's id among the Bot's waiting replies. */
  replyId: string
  channelKey: string
  /** The platform's name, such as "Feishu". */
  channelTitle: string
  /** The group's name; null for the owner's private chat. */
  chatTitle: string | null
  /** The name the Bot's own bot or app has there, which the reply goes out as. */
  sendAs: string | null
  /** The message it answers and who wrote it; null for a turn a report woke. */
  ask: { senderLabel: string | null; text: string } | null
  /** What goes, or went, back. */
  body: string
  /** The files that go, or went, with it, and those that cannot. */
  files?: BotReplyFile[]
  state: 'waiting' | 'sent' | 'kept' | 'failed'
  /** Set when a report of work the chat handed out woke the turn. */
  report?: true
  /** The name of the Routine whose result it is, rather than an answer. */
  routine?: string
  /** Set on a kept one when the agent returned nothing. */
  empty?: true
  /** Who sent it: Kettu at once, or the owner from the card. */
  by?: 'auto' | 'owner'
  /** How long the turn took, for the card's head. */
  tookMs?: number
  /** When it was sent, kept or failed. */
  at?: number
  /** Set when the owner changed the copy that went out. */
  edited?: true
  error?: string
  after: string | null
}

/** One job a Bot's chat handed out, as a row of the receipt in that chat. */
export interface BotReceiptJob {
  requestId: string
  title: string
  agentId: AgentId
  targetHostId: string | null
  targetHostName: string
  projectPath: string
  projectName: string
  /** Set when it works in the Bot's own folder rather than a project. */
  workspace?: true
  branch: string | null
  level?: BotGrantLevel
  sessionId: string | null
  status: BotRequestStatus
  /** Set while it waits queued for earlier work of the Bot to be done. */
  waitsFor?: string
}

/**
 * The jobs one turn of a Bot's chat handed out, one row each; a row opens the job in the Bot's
 * Tasks. The work sessions' reports never land here: the result comes back as a reply or a
 * delivery card.
 */
export interface BotReceiptEntry {
  kind: 'bot_receipt'
  id: string
  botId: string
  jobs: BotReceiptJob[]
  after: string | null
}

/**
 * Kettu's own card in a Bot's main chat when outside work, a comment or a webhook, starts a
 * session: shown to the user only, and never part of the chat agent's context.
 */
export interface BotNoticeEntry {
  kind: 'bot_notice'
  id: string
  botId: string
  requestId: string
  sourceKind: BotRequestSourceKind
  /** The channel or webhook entry it came through, such as "GitHub" or a webhook's name. */
  sourceLabel: string
  /** The channel's key, for its mark. */
  channelKey?: string
  /** Who asked, as the channel names them. */
  senderLabel: string | null
  /** What they asked, cut short. */
  asked: string
  externalUrl?: string | null
  job: BotReceiptJob
  after: string | null
}

/** The user's answer on a Bot's SSH ask: Deny, Just this once, or Add to grants. */
export type BotSshAccessDecision = 'decline' | 'allow_once' | 'allow_permanent'

/** How a Bot's SSH ask ended, which its card shows once answered. */
export type BotSshAccessOutcome =
  | { decision: 'allow_once' | 'allow_permanent'; level: BotSshGrantLevel }
  | { decision: 'decline' | 'expired' | 'ended' }

/**
 * A Bot's ask for an SSH server it has no grant for, or to run commands on one it may only read:
 * Deny, Just this once, or Add to grants.
 */
export interface BotSshAccessEntry {
  kind: 'bot_ssh_access'
  id: string
  botId: string
  botName: string
  serverId: string
  alias: string
  /** The name the user gave it, when there is one. */
  name?: string
  /** `user@host:port`, as the SSH servers list shows it. */
  endpoint: string
  production: boolean
  /** What the Bot may do on it now. */
  current: 'none' | 'read'
  /** What it asks for; the user may allow read-only instead. */
  level: BotSshGrantLevel
  /** The command it wants to run, or why it asks. */
  reason: string
  expiresAt: number
  outcome: BotSshAccessOutcome | null
  device?: FromDevice
  after: string | null
}

/** Kettu's muted line in a Bot's main chat for something the user did to the Bot, such as pausing it. */
export interface BotEventEntry {
  kind: 'bot_event'
  id: string
  botId: string
  botName: string
  event: 'paused' | 'resumed'
  at: number
  after: string | null
}

/** A Bot's code change ready to deliver, in the chat that handed it out. */
export interface BotDeliveryEntry {
  kind: 'bot_delivery'
  id: string
  botId: string
  requestId: string
  title: string
  projectName: string
  projectPath: string
  targetHostId: string | null
  branch: string | null
  sessionId: string | null
  delivery: BotDelivery
  after: string | null
}

/** Lightweight link to a Bot work request dispatched on behalf of a handoff. */
export interface BotHandoffDispatchRef {
  requestId: string
  title: string
  status: BotRequestStatus
  sessionId: string | null
  targetHostId: string | null
  projectPath: string
  projectName: string
}

/** Lightweight inline row inside a normal session showing an @Bot handoff and its summary. */
export interface BotHandoffEntry {
  kind: 'bot_handoff'
  id: string
  botId: string
  botName: string
  botHandle: string
  botSessionId: string | null
  prompt: string
  status: 'sent' | 'completed' | 'failed'
  summary: string | null
  /** Optional linked work requests dispatched by the Bot while fulfilling this handoff. */
  dispatches?: BotHandoffDispatchRef[]
  /** True when handed off from another Bot's main chat (renders compact inline event row). */
  fromBot?: true
  /** The job's short title; absent on rows written before titles. */
  title?: string
  /** When its result came back. */
  endedAt?: number
  after: string | null
}

/** Snapshot of one target server shown inside SSH approval cards. */
export interface SshEntryTarget {
  id: string
  alias: string
  /** The name the user gave it, when there is one. */
  name?: string
  endpoint: string
  tier: SshServerTier
  jumpAlias?: string
}

export type SshAccessOutcome =
  | {
      kind: 'granted'
      leaseId: string
      level: SshAccessLevel
      durationMinutes: SshLeaseDurationMinutes
      revoked?: true
      closedConnections?: number
    }
  | { kind: 'denied' | 'expired' | 'ended' }

/** Card 1: session-scoped Managed SSH access lease request and its folded R1 row. */
export interface SshAccessEntry {
  kind: 'ssh_access'
  id: string
  targets: SshEntryTarget[]
  groupLabel?: string
  requestedLevel: SshAccessLevel
  reason: string
  defaultDurationMinutes: SshLeaseDurationMinutes
  expiresAt: number
  outcome: SshAccessOutcome | null
  device?: FromDevice
  after: string | null
}

export type SshExecPhase =
  'pending_exec' | 'canary_running' | 'pending_rollout' | 'rolling' | 'settled'

export interface SshExecNodeOutcome {
  serverId: string
  alias: string
  status: 'ok' | 'failed' | 'timeout' | 'skipped' | 'cancelled'
  exitCode: number | null
  durationMs: number
  stdout?: string
  stderr?: string
  truncated?: boolean
  error?: string
}

export type SshExecOutcome =
  | {
      kind: 'done' | 'stopped_on_error' | 'canary_stopped' | 'cancelled'
      nodes: SshExecNodeOutcome[]
      stoppedAtAlias?: string
      durationMs: number
    }
  | { kind: 'denied' | 'expired' | 'ended' }

/** Cards 2 & 3: Managed SSH command approval, canary rollout confirmation, and execution summary. */
export interface SshExecEntry {
  kind: 'ssh_exec'
  id: string
  targets: SshEntryTarget[]
  command: string
  cwd?: string
  hasProduction: boolean
  highRiskMatches: HighRiskMatch[]
  defaultCanary: boolean
  canaryTargetAlias: string
  fullAccessOverride: boolean
  expiresAt: number | null
  phase: SshExecPhase
  canaryResult?: SshExecNodeOutcome
  progress?: { completed: number; total: number; currentAlias?: string }
  outcome: SshExecOutcome | null
  device?: FromDevice
  after: string | null
}

/** Card 4: Hard security refusal when a remote host key changed or is not yet verified. */
export interface SshAlertEntry {
  kind: 'ssh_alert'
  id: string
  alertKind: 'host_key_mismatch' | 'unverified_host'
  serverId: string
  alias: string
  endpoint: string
  expectedAlgorithm?: string
  expectedFingerprint?: string
  receivedAlgorithm?: string
  receivedFingerprint?: string
  after: string | null
}

/** What a publish or an unlisting asks the user, whether in a session's card or a dialog. */
export type MarketPublishAsk = Omit<
  MarketPublishEntry,
  'kind' | 'id' | 'expiresAt' | 'auto' | 'outcome' | 'device' | 'after'
>

/**
 * An agent's write to Kettu's memory, at its tool call. A direct write is done when it appears and
 * `undo` names the record that takes it back, null once undone; a confirmation-gated write
 * (read-only/plan/delegated/external global write or external Bot write) is proposed, with `draft`
 * holding what would be written until the user answers.
 */
export interface MemoryWriteEntry {
  kind: 'memory'
  id: string
  layer: MemoryLayer
  action: MemoryAction
  /** The entry written; null for a proposed new entry until it is accepted. */
  memoryId: string | null
  title: string
  status: MemoryWriteStatus
  undo: string | null
  draft: MemoryDraft | null
  /** Set when a paired device gave the answer; the host's own windows give none. */
  device?: FromDevice
  /** The agent's entry before it, to put it back after a replay. */
  after: string | null
}

/**
 * Whether a memory thread entry is a user-confirmation proposal (`proposed`, `accepted`, or
 * `declined`) rather than an immediate write step (`written` or `undone`).
 */
export function isMemoryProposal(entry: Pick<MemoryWriteEntry, 'layer' | 'status'>): boolean {
  return entry.status === 'proposed' || entry.status === 'accepted' || entry.status === 'declined'
}

/**
 * Whether a memory thread entry is an immediate write step (`written` or `undone`) that renders as
 * a step card and folds into a work run.
 */
export function isMemoryStep(entry: Pick<MemoryWriteEntry, 'layer' | 'status'>): boolean {
  return !isMemoryProposal(entry)
}

/**
 * Whether a notice entry is an agent/extension informational status note (such as a Pi extension's
 * `info` `notify` call) that folds into adjacent turn steps instead of breaking the thread as a
 * top-level alert. Warnings, errors, and Kettu's own anchored/causal notices stay top-level.
 */
export function isStepInfoNotice(entry: ThreadEntry): boolean {
  return (
    entry.kind === 'notice' &&
    entry.severity === 'info' &&
    entry.cause === undefined &&
    entry.after === undefined &&
    entry.configWarning === undefined
  )
}

export type ToolKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'think'
  | 'fetch'
  | 'switch_mode'
  | 'other'

/**
 * Why a question ended before the user answered: the user stopped it, the agent or Kettu stopped or
 * restarted, a new message took its place, or interactive cards were unavailable in this turn.
 */
export type QuestionEnd = 'cancelled' | 'interrupted' | 'replaced' | 'unavailable'

export interface ToolEntry {
  kind: 'tool'
  id: string
  title: string
  toolKind: ToolKind
  // ACP has no cancelled status: the host sets it when a turn ends before the tool finished.
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'cancelled'
  content: ToolContent[]
  locations: { path: string; line?: number }[]
  permission: PendingPermission | null
  permissionResult:
    // by: answered within a scope, a Routine's, a task step's or a Bot's level (results stored
    // before 'bot' say 'routine' for a Bot too); device: answered on a paired device; relayed:
    // answered through a plugin's channel; name: a question's answer;
    // questions: what each question of an ask got, in the agent's order
    | {
        optionId: string
        kind: PermissionKind
        // side: refused since the side chat it is in may change nothing
        by?: 'routine' | 'task' | 'bot' | 'side'
        device?: FromDevice
        // A plugin relayed the answer, which the user gave where `from` says
        relayed?: { plugin: string; from: string | null }
        name?: string
        questions?: AnsweredQuestion[]
        // The note sent with the answer, such as what to change in a plan
        note?: string
        // What a form sent: each field's title and its value as it read
        fields?: AnsweredField[]
      }
    | 'cancelled'
    | 'withdrawn'
    | null
  rawInput?: string // the command or input as text, when the agent sent one
  description?: string // what a command does, in the agent's words (Claude Code's Bash)
  /** The agent's own name for the work this call is part of; the work line shows it. */
  label?: string
  // The agent's question, when the call asks the user to pick an answer rather than to allow it.
  question?: string
  /** Why its question ended with no answer; absent when the agent went on without one. */
  questionEnd?: QuestionEnd | null
  // A plan to approve: its number since the last approved plan, from 1; kept once answered.
  planVersion?: number
  // A request from an MCP server, kept once answered: what it asked, without the form's fields.
  elicitation?: { server: string; kind: 'form' | 'url'; url?: string }
  /**
   * What a call of one of Kettu's workflow tools returned beside its text, which its card draws; absent
   * where the harness did not pass it on, such as Claude Code for a call that returned an error.
   */
  structured?: Record<string, unknown>
  /** True once the file changes produced by this tool call have been undone via turn undo. */
  undone?: boolean
  /** Upstream auto-review decision metadata (e.g. Antigravity CLI 1.5.25+ `autoReview`). */
  autoReview?: ToolAutoReview
  /** The assistant of an external Bot set this going beside the conversation. */
  subtask?: ExternalSubtask
  /** The picture this call makes, as the host follows it; absent for any other call. */
  drawing?: ToolDrawing
  /** The entry of the call whose picture this one only waited for, which shows it in its place. */
  drawingOf?: string
}

/** Structured trigger reported by an agent's automatic permission review (e.g. agy 1.5.25+). */
export interface ToolAutoReviewTrigger {
  type: string
  detail?: string
}

/** Approval metadata emitted by an agent's automatic permission review (e.g. agy 1.5.25+). */
export interface ToolAutoReview {
  decision: 'approved' | 'escalated'
  mode?: string
  trigger?: ToolAutoReviewTrigger
}

/** 结构化 Diff 中的单个变更块（含自适应唯一上下文与精确 1-based 行号）。 */
export interface DiffHunk {
  /** 1-based 修改前起始行号。 */
  oldStart: number
  /** 1-based 修改后起始行号。 */
  newStart: number
  /** 修改前 hunk 文本（含自适应唯一上下文，严格保留行尾 `\n` 语义）。 */
  oldText: string
  /** 修改后 hunk 文本（含自适应唯一上下文，严格保留行尾 `\n` 语义）。 */
  newText: string
  /** 是否紧贴文件首行（供 Turn Undo 严格边界锚定）。 */
  atStart?: boolean
  /** 是否紧贴文件尾行（供 Turn Undo 严格边界锚定）。 */
  atEnd?: boolean
}

export type ToolContent =
  | {
      type: 'markdown'
      markdown: string
      /**
       * 流式命令输出增量拼接时记录原文本末尾是否带 `\n`（围栏代码块会剥离末尾单个换行），
       * 避免多段 `entry.appendOutput` 拼接丢失换行；终态覆盖或向旧设备降级时会清除。
       */
      trailingNewline?: boolean
    }
  | {
      type: 'diff'
      path: string
      oldText: string | null
      newText: string
      /** 单 Hunk 内联时的 1-based 修改前起始行号（与 `newStart` 成对出现，与 `hunks` 互斥）。 */
      oldStart?: number
      /** 单 Hunk 内联时的 1-based 修改后起始行号（与 `oldStart` 成对出现，与 `hunks` 互斥）。 */
      newStart?: number
      /** 单 Hunk 内联时是否紧贴文件首行（供 Turn Undo 严格边界锚定）。 */
      atStart?: boolean
      /** 单 Hunk 内联时是否紧贴文件尾行（供 Turn Undo 严格边界锚定）。 */
      atEnd?: boolean
      /**
       * 多 Hunk 结构化列表（`length >= 2`，严格按行号递增且互不重叠）。
       * 存在时外层 `oldText` 与 `newText` 固定为 `''`，与外层单 Hunk 字段互斥。
       */
      hunks?: DiffHunk[]
      /** 归一化前修改前文件的总行数（可选）。 */
      oldLineCount?: number
      /** 归一化前修改后文件的总行数（可选）。 */
      newLineCount?: number
      /** True when `oldText` is null because prior existence/content was unknown (never delete on undo). */
      beforeUnknown?: true
      /** Pre-change line-ending map (`'crlf'` or RLE `(?:[1-9]\d*[cl])+`) when normalized from CRLF/mixed. */
      oldEol?: string
    }
  | { type: 'ref'; ref: ContentRef }

/** `ToolContent` 中 `type: 'diff'` 分支的类型别名，便于全栈复用。 */
export type DiffContent = Extract<ToolContent, { type: 'diff' }>

export interface PendingPermission {
  requestId: string
  options: PermissionOption[]
  // An ask's questions, answered together. `options` then holds the first question's choices and
  // Something else, for a client that does not know `questions`.
  questions?: PendingQuestion[]
  // The card shows all the questions at once, instead of one at a time
  questionsTogether?: true
  // The user's own rules want this asked: no saved allow answers it
  mustAsk?: true
  // A plan to approve: the agent's plan, and the one it revises when the user sent that back.
  plan?: { markdown: string; previous: string | null }
  // An MCP server's request: a form to fill in, or a page to open.
  elicitation?: PendingElicitation
  // Whether the card labels the request Risky, as the host judged it; a request stored without
  // it is judged by its tool kind alone.
  risky?: boolean
  /** 三档风险等级（存在时优先于旧版 boolean `risky`）。 */
  risk?: 'safe' | 'risky' | 'destructive'
  /** 主进程给出的拦截原因说明（例如 Auto 模式下解释为何需要确认）。 */
  reason?: string
  /** Upstream auto-review escalation metadata attached to this permission request. */
  autoReview?: ToolAutoReview
  /** Resolved concrete MCP tool identity `(server, tool)` when Bot-level MCP authorization applies. */
  mcpTool?: { server: string; tool: string }
}

export interface PermissionOption {
  id: string
  name: string // may hold `code` spans
  kind: PermissionKind
  // What the option does, or what a question's answer means, in the agent's words
  description?: string
  // The option a card that confirms starts with chosen, such as the mode a plan builds in
  preferred?: boolean
  // The option goes with a note the user writes in the card, such as what to change in a plan
  note?: boolean
}

/** An MCP server's request through the agent; `server` is the name it shows. */
export type PendingElicitation =
  | { kind: 'form'; server: string; message: string; fields: FormField[] }
  | { kind: 'url'; server: string; message: string; url: string }

/** One field of an MCP server's form, from its JSON Schema property `key`. */
export type FormField = {
  key: string
  title: string
  description?: string
  required: boolean
} & (
  | {
      type: 'text'
      format?: 'email' | 'uri' | 'date' | 'date-time'
      minLength?: number
      maxLength?: number
      default?: string
    }
  | { type: 'number'; integer: boolean; minimum?: number; maximum?: number; default?: number }
  | { type: 'boolean'; default?: boolean }
  | { type: 'choice'; choices: FormChoice[]; default?: string }
  | {
      type: 'choices'
      choices: FormChoice[]
      minItems?: number
      maxItems?: number
      default?: string[]
    }
)

export interface FormChoice {
  value: string
  label: string
}

/** A form's answer, by field key: what a field of each type takes. */
export type FormValues = Record<string, string | number | boolean | string[]>

/** What the entry keeps of a submitted field: its title and its value as text. */
export interface AnsweredField {
  title: string
  value: string
}

export interface PendingQuestion {
  header: string
  question: string
  multiSelect: boolean
  options: { label: string; description?: string }[]
  // Whether the user may write an answer of their own
  allowsText: boolean
  // Whether the answer is a secret: typed as dots, never kept
  secret: boolean
}

/** What the user gave one question: option indexes, and the text they wrote instead or as well. */
export interface QuestionAnswer {
  // The question's position in the ask
  question: number
  choices: number[]
  text?: string
}

/** What the card keeps of one question once the ask is answered; no answer for a secret one. */
export interface AnsweredQuestion {
  question: string
  answered: boolean
  answer?: string
}

export type PermissionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always'
export type StopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled'
export type UserContent =
  // `command`: the text starts with one of Kettu's commands, which the host expanded; the text
  // stays what the user typed.
  // `asWritten`: the user sent the text again after a plugin changed it, so none is asked this time.
  | { type: 'text'; text: string; command?: CommandRun; asWritten?: true }
  | { type: 'ref'; ref: ContentRef }
export type ContentRef =
  | { kind: 'image'; mimeType: string; data: string }
  // An image the host keeps in its thread store, whose bytes `sessions.blob` reads by `blob`,
  // their SHA-256; only for a client that said it reads them (`IMAGE_REFS_FEATURE`).
  | { kind: 'image'; mimeType: string; blob: string }
  // A sound or a clip the conversation carries, `size` its bytes; `name` from a resource's URI.
  | { kind: 'audio'; mimeType: string; data: string; size: number; name: string | null }
  | { kind: 'video'; mimeType: string; data: string; size: number; name: string | null }
  | { kind: 'link'; uri: string; name: string }
  | { kind: 'attachment'; attachment: Attachment } // what the user added, see attachments
  // A terminal, browser tab or device of the session the user referenced, which lets its agent use
  // it; `name` as it read then.
  | { kind: 'terminal'; terminalId: string; name: string }
  | { kind: 'page'; tabId: string; name: string }
  | { kind: 'device'; deviceId: string; name: string }
  | PluginItemRef
  | { kind: 'unsupported'; label: string }

export interface Attachment {
  id: string // the host's record while a draft or the queue holds it; unique in a thread
  type: 'image' | 'file' | 'folder' | 'text' // 'text' is a long paste
  name: string // the file's name, or "Image 1", "Pasted text 1"
  uri: string | null // the original's file:// URI; null for a pasted image or text
  mimeType: string | null
  size: number | null // bytes: what was sent, or the file's when it went as a link
  sent: 'image' | 'embedded' | 'linked' | 'inline' | null // how it went; null until sent
  thumb: string | null // an image's thumbnail, a 224 px WebP data URL
  blob: string | null // SHA-256 of the bytes kept in the thread store: an image or a pasted text
  /** True for multi-frame animated images (such as animated GIFs) kept unflattened and sent as links. */
  animated?: true
  /** A user-written note on a captured browser region, sent alongside this image. */
  browserNote?: string
  /** True for a screenshot captured from the browser region tool, even when its note is empty. */
  browserCapture?: true
}

export interface PlanItem {
  content: string
  priority: 'high' | 'medium' | 'low'
  status: 'pending' | 'in_progress' | 'completed'
  /** Child/subagent session ids linked to this step in spawn order. Optional for older hosts/entries. */
  sessionIds?: string[]
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

const AGY_INLINE_WARNING = /^\n\u26a0 ([^\n]+)\n$/

/**
 * Extracts the error message from an Antigravity (`agy`) inline runtime warning sent as an
 * ordinary `agent_message_chunk` (`"\n⚠ <message>\n"` without an emoji variation selector).
 */
export function parseAgyInlineWarning(text: string): string | null {
  // Fast prefix/suffix guard to skip regex execution on ordinary replies.
  if (
    text.length < 5 ||
    text.charCodeAt(0) !== 10 ||
    text.charCodeAt(1) !== 0x26a0 ||
    text.charCodeAt(2) !== 32 ||
    text.charCodeAt(text.length - 1) !== 10
  ) {
    return null
  }
  const match = AGY_INLINE_WARNING.exec(text)
  const message = match?.[1]?.trim()
  return message ? message : null
}

/** Fields an `entry.update` may change; `kind` and `id` never change. */
export type EntryChanges = Partial<DistributiveOmit<ThreadEntry, 'kind' | 'id'>>

export type Patch =
  | { op: 'entry.add'; entry: ThreadEntry }
  | { op: 'entry.appendText'; id: string; text: string } // agent and thought markdown, compaction summary
  | { op: 'entry.appendOutput'; id: string; text: string } // 流式命令输出的增量片段
  | { op: 'entry.update'; id: string; changes: EntryChanges }
  | { op: 'session.update'; changes: Partial<SessionView> }
  | { op: 'thread.reset' } // before a session/load replay
  | { op: 'thread.truncate'; id: string } // the entry and all after it leave, as an edit from it does

export interface PatchBatch {
  sessionId: string
  seq: number
  /** The seq of the first batch, when this one merges several up to `seq`, as a slow device gets. */
  from?: number
  /** The start of the host it comes from, as its snapshots name it; absent from older hosts. */
  epoch?: string
  patches: Patch[]
}

/**
 * Whether two parts of a session can come from one start of its host. A host counts `seq` in memory
 * and begins again when it restarts, so numbers of two starts never compare. Older hosts do not say.
 */
export function sameEpoch(a: { epoch?: string }, b: { epoch?: string }): boolean {
  return a.epoch === undefined || b.epoch === undefined || a.epoch === b.epoch
}

export type PlanEntry = Extract<ThreadEntry, { kind: 'plan' }>

/** A session as it is shown: its view and the latest page of its thread. */
export interface SessionSnapshot {
  session: SessionView
  entries: ThreadEntry[]
  seq: number
  /** The start of the host that counts `seq`, new each time it starts; absent from older hosts. */
  epoch?: string
  /** A live session's host clock when it was taken, so a client can correct for its own. */
  hostNow?: number
  /** The cursor for the page before `entries`, or null when they start the thread. */
  older: number | null
  /** The latest plan when it lies before `entries`, for the plan in the top bar. */
  plan: PlanEntry | null
}

/** A page of older entries, read with the `older` cursor of the page after it. */
export interface OlderPage {
  entries: ThreadEntry[]
  older: number | null
}

/**
 * A bounded window of entries around a target position or advancing an unloaded history gap.
 * `older` is the cursor before `entries` (null at the thread's start) and `newer` is the cursor
 * for the next unloaded entry below the request's `before` bound (null when `entries` reach it).
 */
export interface PageWindow {
  entries: ThreadEntry[]
  older: number | null
  newer: number | null
}

/**
 * What stands for a tool output too long to send in the pages of a device that sent
 * `TOOL_DIGESTS_FEATURE`; `sessions.entry` reads the entry whole. `size` is the left-out text's
 * length in UTF-8 bytes, a diff's old and new text together.
 */
export type ToolContentDigest =
  | { type: 'digest'; of: 'markdown'; size: number; lines: number }
  | {
      type: 'digest'
      of: 'diff'
      path: string
      size: number
      /** Lines added and removed; null when the change is too large to compare quickly. */
      added: number | null
      removed: number | null
    }

/** What stands for a tool call's input too long to send, in place of `rawInput`. */
export interface ToolInputDigest {
  size: number
  lines: number
}

/**
 * A tool entry in such a device's pages. A call that waits for an answer is always whole. A later
 * patch may set `rawInput` beside `rawInputDigest`, and then it is the input.
 */
export type DigestedToolEntry = Omit<ToolEntry, 'content' | 'rawInput'> & {
  content: (ToolContent | ToolContentDigest)[]
  rawInput?: string
  rawInputDigest?: ToolInputDigest
}

export type DigestedThreadEntry = Exclude<ThreadEntry, ToolEntry> | DigestedToolEntry

export type AnyToolContent = ToolContent | ToolContentDigest

export type DiffContentItem =
  Extract<ToolContent, { type: 'diff' }> | Extract<ToolContentDigest, { of: 'diff' }>

export function isToolContentDigest(item: AnyToolContent): item is ToolContentDigest {
  return item.type === 'digest'
}

export function isDiffContentItem(item: AnyToolContent): item is DiffContentItem {
  return item.type === 'diff' || (item.type === 'digest' && item.of === 'diff')
}

export function diffPathOf(item: AnyToolContent): string | null {
  return isDiffContentItem(item) ? item.path : null
}

/** Views a tool entry's content items, including digests delivered to `TOOL_DIGESTS_FEATURE` clients. */
export function toolContentItems(
  entry: Pick<ToolEntry | DigestedToolEntry, 'content'>,
): readonly AnyToolContent[] {
  return entry.content as readonly AnyToolContent[]
}

/** Whether a tool entry still contains digested input or content that needs `sessions.entry`. */
export function hasToolDigest(entry: ThreadEntry | DigestedThreadEntry | undefined): boolean {
  if (!entry || entry.kind !== 'tool') return false
  if (
    'rawInputDigest' in entry &&
    entry.rawInputDigest !== undefined &&
    entry.rawInput === undefined
  ) {
    return true
  }
  return toolContentItems(entry).some(isToolContentDigest)
}

/** `SessionSnapshot` as a device that sent `TOOL_DIGESTS_FEATURE` gets it. */
export type DigestedSnapshot = Omit<SessionSnapshot, 'entries'> & {
  entries: DigestedThreadEntry[]
}

/** `OlderPage` as a device that sent `TOOL_DIGESTS_FEATURE` gets it. */
export interface DigestedPage {
  entries: DigestedThreadEntry[]
  older: number | null
}

/** `PageWindow` as a device that sent `TOOL_DIGESTS_FEATURE` gets it. */
export interface DigestedPageWindow {
  entries: DigestedThreadEntry[]
  older: number | null
  newer: number | null
}

/** A session's thread, normalized so one entry can change without touching the others. */
export interface ThreadState {
  session: SessionView
  order: string[]
  byId: Record<string, ThreadEntry>
}

/** Thrown for a patch that names an entry the thread does not have. */
export class UnknownEntryError extends Error {
  constructor(readonly entryId: string) {
    super(`Patch for unknown entry "${entryId}"`)
    this.name = 'UnknownEntryError'
  }
}

/** Whether `value` is a non-empty string usable as a thread entry id. */
export function isValidEntryId(value: unknown): value is string {
  return typeof value === 'string' && value !== ''
}

/** Whether `value` is an optimistic client-side sending entry id (`sending-*`). */
export function isOptimisticSendingId(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('sending-')
}

export function threadFromSnapshot(snapshot: Omit<SessionSnapshot, 'older' | 'plan'>): ThreadState {
  const byId: Record<string, ThreadEntry> = {}
  const order: string[] = []
  for (const entry of snapshot.entries) {
    if (!entry || !isValidEntryId(entry.id)) continue
    if (!(entry.id in byId)) order.push(entry.id)
    byId[entry.id] = entry
  }
  return { session: snapshot.session, order, byId }
}

export function threadEntries(state: ThreadState): ThreadEntry[] {
  return state.order.map((id) => state.byId[id]!)
}

type Notice = Extract<ThreadEntry, { kind: 'notice' }>

/** A workflow version a Full access session approved without the user, as its notice names it. */
export interface ApprovedWorkflowNotice {
  /** The workflow's id in the session host's library, for the link to its page. */
  id: string
  name: string
  /** The listing's or plugin's version; null when the source has none. */
  version: string | null
  /** SHA-256 of the approved file, hex. */
  hash: string
  /** The session saved it to the library, so Undo removes it again. */
  saved?: boolean
}

function isApprovedWorkflowNotice(value: unknown): value is ApprovedWorkflowNotice {
  if (typeof value !== 'object' || value === null) return false
  const v = value as Record<string, unknown>
  return (
    typeof v.id === 'string' &&
    typeof v.name === 'string' &&
    (v.version === null || typeof v.version === 'string') &&
    typeof v.hash === 'string' &&
    (v.saved === undefined || typeof v.saved === 'boolean')
  )
}

/** A turn that ended on a notice, with the message it was sent for. */
export interface EndedTurn {
  notice: Notice
  prompt: Extract<ThreadEntry, { kind: 'user' }>
}

/** The latest turn, when it ended on a notice of one of `causes`: that notice and its prompt. */
function turnEndedOn(
  state: Pick<ThreadState, 'order' | 'byId'>,
  causes: readonly NonNullable<Notice['cause']>[],
): EndedTurn | null {
  let notice: Notice | null = null
  for (let i = state.order.length - 1; i >= 0; i--) {
    const entry = state.byId[state.order[i]!]
    if (!entry) continue
    if (entry.kind === 'user' && !entry.steered) return notice && { notice, prompt: entry }
    if (notice) continue
    if (entry.kind === 'notice' && entry.dismissed) continue
    if (entry.kind === 'notice' && entry.cause && causes.includes(entry.cause)) notice = entry
    // A retry runs under the same prompt, so work after the notice means it went through.
    else if (entry.kind !== 'notice' && entry.kind !== 'git') return null
  }
  return null
}

const RETRYABLE_CAUSES = ['out_of_credit', 'turn_failed', 'protocol_conversion_failed'] as const

/** The latest turn, when its model provider refused it for want of credit: its notice and prompt. */
export function outOfCreditTurn(state: Pick<ThreadState, 'order' | 'byId'>): EndedTurn | null {
  return turnEndedOn(state, ['out_of_credit'])
}

/** The latest turn, when it failed so that Retry sends its message again: its notice and prompt. */
export function retryableTurn(state: Pick<ThreadState, 'order' | 'byId'>): EndedTurn | null {
  return turnEndedOn(state, RETRYABLE_CAUSES)
}

/**
 * The trailing retryable failure notice on a thread page when the page does not contain the turn's
 * opening user prompt (for example, when PAGE_LIMIT or a background-wait boundary cut a long
 * failed turn mid-turn).
 */
export function trailingRetryableNotice(state: Pick<ThreadState, 'order' | 'byId'>): Notice | null {
  let notice: Notice | null = null
  for (let i = state.order.length - 1; i >= 0; i--) {
    const entry = state.byId[state.order[i]!]
    if (!entry) continue
    if (entry.kind === 'user' && !entry.steered) return null
    if (notice) continue
    if (entry.kind === 'notice' && entry.dismissed) continue
    if (
      entry.kind === 'notice' &&
      entry.cause &&
      (RETRYABLE_CAUSES as readonly string[]).includes(entry.cause)
    ) {
      notice = entry
    } else if (entry.kind !== 'notice' && entry.kind !== 'git') {
      return null
    }
  }
  return notice
}

/**
 * Whether a stored thread page ends on a retryable failure notice without containing the turn's
 * opening user prompt (for example, when PAGE_LIMIT cut a long failed turn mid-turn).
 */
export function hasTrailingRetryableNotice(state: Pick<ThreadState, 'order' | 'byId'>): boolean {
  return trailingRetryableNotice(state) !== null
}

/** 规范化失败提示卡报错文案，用于比对同报错的限额失败提示。 */
function normalizeNoticeErrorText(text: string): string {
  return text.replace(/\r\n/g, '\n').trim()
}

/**
 * 查找线程末尾紧邻的上一条可见条目，跳过不在对话流中直接渲染的隐藏条目
 *（如顶部栏展示的 `plan` 与由交互卡片代展的 `approval` 确认消息）。
 */
export function lastVisibleEntry(state: Pick<ThreadState, 'order' | 'byId'>): ThreadEntry | null {
  for (let i = state.order.length - 1; i >= 0; i--) {
    const entry = state.byId[state.order[i]!]
    if (!entry) continue
    if (entry.kind === 'plan') continue
    if (entry.kind === 'user' && entry.approval) continue
    if (entry.kind === 'notice' && entry.dismissed) continue
    return entry
  }
  return null
}

/**
 * 查找线程末尾紧邻的上一条可见条目是否为与当前报错文本一致的失败 notice：
 * 当后台任务唤醒回合（`byAgent`）再次撞上同一未重置限额窗口时，用于就地复用原失败卡，
 * 避免叠出缺操作按钮的割裂失败卡。
 */
export function trailingSameErrorNotice(
  state: Pick<ThreadState, 'order' | 'byId'>,
  errorText: string,
): Notice | null {
  const entry = lastVisibleEntry(state)
  if (!entry || entry.kind !== 'notice' || entry.severity !== 'error') return null
  // 仅复用普通回合失败提示卡，排除进程退出、余额不足、暂停汇报、更新恢复等专用提示卡。
  if (entry.cause !== undefined && entry.cause !== 'turn_failed') return null
  const expected = normalizeNoticeErrorText(errorText)
  if (!expected) return null
  const existing = normalizeNoticeErrorText(entry.description ?? entry.title)
  return existing === expected ? entry : null
}

/** 倒序查找线程中最后一条未关闭的错误级别（`severity === 'error'`）提示卡。 */
export function latestErrorNotice(state: Pick<ThreadState, 'order' | 'byId'>): Notice | null {
  for (let i = state.order.length - 1; i >= 0; i--) {
    const entry = state.byId[state.order[i]!]
    if (entry?.kind === 'notice' && entry.severity === 'error' && !entry.dismissed) return entry
  }
  return null
}

/** Presentation state of a `turn_failed` notice entry. */
export type TurnFailedNoticeState = 'active' | 'recovered' | 'dismissed'

const TURN_ENDING_NOTICE_CAUSES: ReadonlySet<NonNullable<Notice['cause']>> = new Set([
  'agent_stopped',
  'out_of_credit',
  'turn_failed',
  'protocol_conversion_failed',
  'update_resume_blocked',
])

/**
 * Returns the trailing unrecovered `turn_failed` notice at the end of a thread, or `null` when
 * subsequent user input, agent output, tool/thought/turn_end work, or another terminal notice
 * followed it. Trailing `git` events, dismissed notices, and non-causal notices do not mark the
 * failure recovered, matching `turnEndedOn`.
 */
export function trailingTurnFailedNotice(
  state: Pick<ThreadState, 'order' | 'byId'>,
): Notice | null {
  for (let i = state.order.length - 1; i >= 0; i--) {
    const entry = state.byId[state.order[i]!]
    if (!entry) continue
    if (entry.kind === 'notice') {
      if (entry.dismissed) continue
      if (entry.cause === 'turn_failed') return entry
      if (entry.cause && TURN_ENDING_NOTICE_CAUSES.has(entry.cause)) return null
      continue
    }
    if (entry.kind === 'git') continue
    return null
  }
  return null
}

/**
 * Classifies a `turn_failed` notice as still trailing/active (`'active'`), recovered or superseded
 * by subsequent activity (`'recovered'`), or permanently dismissed (`'dismissed'`). Returns `null`
 * when `entryId` is missing or not a `turn_failed` notice.
 */
export function turnFailedNoticeState(
  state: Pick<ThreadState, 'order' | 'byId'> | null | undefined,
  entryId: string,
): TurnFailedNoticeState | null {
  if (!state) return null
  const entry = state.byId[entryId]
  if (entry?.kind !== 'notice' || entry.cause !== 'turn_failed') return null
  if (entry.dismissed) return 'dismissed'
  return trailingTurnFailedNotice(state)?.id === entryId ? 'active' : 'recovered'
}

/** Whether a notice entry can be permanently dismissed via `sessions.dismissNotice`. */
export function canDismissTurnFailedNotice(
  state: Pick<ThreadState, 'order' | 'byId'> | null | undefined,
  entryId: string,
): boolean {
  return turnFailedNoticeState(state, entryId) === 'recovered'
}

/** 分页截断导致起始用户消息在页外时，供失败卡片重试按钮使用的稳定空内容引用。 */
export const EMPTY_RETRY_CONTENT: readonly UserContent[] = []

/**
 * 判断指定失败提示卡是否应展示「重试 / 报告问题」操作按钮，并返回待重发的用户内容引用；
 * 返回 `null` 表示当前卡片不展示操作按钮（例如非末尾失败、子代理会话或会话仍在运行）。
 */
export function failedTurnRetryContent(
  replica: { state: ThreadState | null; older: number | null } | undefined,
  entryId: string,
): readonly UserContent[] | null {
  const state = replica?.state
  if (!state || state.session.origin === 'subagent') return null
  const { status } = state.session
  // 优先检查状态，避免流式输出期间扫描整条线程。
  if (status !== 'ready' && status !== 'closed') return null
  const turn = retryableTurn(state)
  if (turn) return turn.notice.id === entryId ? turn.prompt.content : null
  if (replica.older !== null && trailingRetryableNotice(state)?.id === entryId) {
    return EMPTY_RETRY_CONTENT
  }
  return null
}

/**
 * 判断指定错误提示卡是否为当前应挂载「限额自动继续 / 不会自动继续」状态行的最新失败卡：
 * 仅在会话空闲（`ready` / `closed`）且该条目为线程中最后一条错误提示卡时返回 `true`。
 */
/** Whether `entry` represents real agent output or work (excluding empty streaming placeholders). */
export function isAgentOutputEntry(entry: ThreadEntry): boolean {
  switch (entry.kind) {
    case 'agent':
      return entry.markdown.trim() !== '' || entry.attachments.length > 0
    case 'thought':
      return entry.markdown.trim() !== ''
    case 'tool':
    case 'plan':
    case 'subagent':
    case 'session_started':
    case 'artifact':
    case 'genui':
      return true
    default:
      return false
  }
}

/**
 * Whether a failed turn's opening user prompt had already produced real agent output and settled
 * on an earlier `turn_end` before this failure (for example, a background wakeup resumed work
 * after `waitingBackground` and then failed). Retrying such a segment should continue in place
 * instead of resending the stale prompt, whereas a zero-output `turn_end` must still resend the
 * original user prompt and attachments.
 */
export function failedAfterTurnEnd(
  state: Pick<ThreadState, 'order' | 'byId'>,
  turn: EndedTurn,
): boolean {
  const start = state.order.indexOf(turn.prompt.id)
  const end = state.order.indexOf(turn.notice.id)
  if (start < 0 || end <= start) return false
  let hasOutput = false
  for (let i = start + 1; i < end; i++) {
    const entry = state.byId[state.order[i]!]
    if (!entry) continue
    if (entry.kind === 'turn_end') {
      if (hasOutput) return true
      continue
    }
    if (isAgentOutputEntry(entry)) hasOutput = true
  }
  return false
}

/** The id the agent gave a message, from its entry id (`m:<messageId>`); null when it gave none. */
export function entryMessageId(id: string | null | undefined): string | null {
  if (!isValidEntryId(id)) return null
  return id.startsWith('m:') ? id.slice(2).replace(/#(agent|thought|user)(?:#\d+)?$/, '') : null
}

/** Puts older entries before the thread's own, skipping any it already has. */
export function prependEntries(state: ThreadState, entries: readonly ThreadEntry[]): ThreadState {
  const added: ThreadEntry[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    if (!entry || !isValidEntryId(entry.id) || entry.id in state.byId || seen.has(entry.id)) {
      continue
    }
    seen.add(entry.id)
    added.push(entry)
  }
  if (added.length === 0) return state
  const byId = { ...state.byId }
  for (const entry of added) byId[entry.id] = entry
  return {
    session: state.session,
    order: [...added.map((entry) => entry.id), ...state.order],
    byId,
  }
}

/**
 * Inserts `entries` immediately before `beforeEntryId`, skipping any already in `state`.
 * Used to grow a jumped history window forward or the live tail backward into an unloaded gap.
 */
export function insertEntriesBefore(
  state: ThreadState,
  beforeEntryId: string,
  entries: readonly ThreadEntry[],
): ThreadState {
  const at = state.order.indexOf(beforeEntryId)
  if (at < 0) return state
  const added: ThreadEntry[] = []
  const seen = new Set<string>()
  for (const entry of entries) {
    if (!entry || !isValidEntryId(entry.id) || entry.id in state.byId || seen.has(entry.id)) {
      continue
    }
    seen.add(entry.id)
    added.push(entry)
  }
  if (added.length === 0) return state
  const byId = { ...state.byId }
  for (const entry of added) byId[entry.id] = entry
  return {
    session: state.session,
    order: [
      ...state.order.slice(0, at),
      ...added.map((entry) => entry.id),
      ...state.order.slice(at),
    ],
    byId,
  }
}

/**
 * Replaces everything before `beforeEntryId` with `entries` while keeping the live tail from
 * `beforeEntryId` onward untouched (deduplicating any overlap with the kept tail).
 */
export function replacePrefixBefore(
  state: ThreadState,
  beforeEntryId: string,
  entries: readonly ThreadEntry[],
): ThreadState {
  const at = state.order.indexOf(beforeEntryId)
  if (at < 0) return state
  const tailOrder = state.order.slice(at)
  const byId: Record<string, ThreadEntry> = {}
  for (const id of tailOrder) {
    const entry = state.byId[id]
    if (entry) byId[id] = entry
  }
  const prefixIds: string[] = []
  for (const entry of entries) {
    if (!entry || !isValidEntryId(entry.id) || entry.id in byId) continue
    byId[entry.id] = entry
    prefixIds.push(entry.id)
  }
  if (at === 0 && prefixIds.length === 0) return state
  return {
    session: state.session,
    order: [...prefixIds, ...tailOrder],
    byId,
  }
}

/**
 * Applies patches in order and returns a new state that shares every object the
 * patches did not change, so a component selecting one entry re-renders only for it.
 * With `partial`, the state holds only the latest pages of the thread, and a patch for an entry
 * it does not have changes one on an older page, which reads it as patched later.
 */
export function applyPatches(
  state: ThreadState,
  patches: readonly Patch[],
  { partial = false }: { partial?: boolean } = {},
): ThreadState {
  let { session, order, byId } = state
  let byIdCopied = false
  let orderCopied = false

  const writableById = (): Record<string, ThreadEntry> => {
    if (!byIdCopied) {
      byId = { ...byId }
      byIdCopied = true
    }
    return byId
  }
  const writableOrder = (): string[] => {
    if (!orderCopied) {
      order = [...order]
      orderCopied = true
    }
    return order
  }

  for (const patch of patches) {
    switch (patch.op) {
      case 'entry.add': {
        if (!patch.entry || !isValidEntryId(patch.entry.id)) break
        const exists = patch.entry.id in byId
        writableById()[patch.entry.id] = patch.entry
        if (!exists) writableOrder().push(patch.entry.id)
        break
      }
      case 'entry.appendText': {
        if (!isValidEntryId(patch.id)) break
        const entry = byId[patch.id]
        if (!entry) {
          if (partial) break
          throw new UnknownEntryError(patch.id)
        }
        writableById()[patch.id] = appendText(entry, patch.text)
        break
      }
      case 'entry.appendOutput': {
        if (!isValidEntryId(patch.id)) break
        const entry = byId[patch.id]
        if (!entry) {
          if (partial) break
          throw new UnknownEntryError(patch.id)
        }
        const next = appendToolOutput(entry, patch.text)
        if (next !== entry) writableById()[patch.id] = next
        break
      }
      case 'entry.update': {
        if (!isValidEntryId(patch.id)) break
        const entry = byId[patch.id]
        if (!entry) {
          if (partial) break
          throw new UnknownEntryError(patch.id)
        }
        const merged = updatedEntry(entry, patch.changes) as ThreadEntry & {
          rawInputDigest?: ToolInputDigest
        }
        if (
          merged.kind === 'tool' &&
          'rawInput' in patch.changes &&
          patch.changes.rawInput !== undefined
        ) {
          delete merged.rawInputDigest
        }
        writableById()[patch.id] = merged
        break
      }
      case 'session.update':
        session = { ...session, ...patch.changes }
        break
      case 'thread.reset':
        byId = {}
        order = []
        byIdCopied = true
        orderCopied = true
        break
      case 'thread.truncate': {
        // One a partial state lacks is on an older page: a snapshot follows, as the cursor moves.
        const at = patch.id in byId ? order.indexOf(patch.id) : -1
        if (at < 0) throw new UnknownEntryError(patch.id)
        const dropped = order.slice(at)
        order = order.slice(0, at)
        orderCopied = true
        const next = writableById()
        for (const id of dropped) delete next[id]
        break
      }
    }
  }

  if (session === state.session && order === state.order && byId === state.byId) return state
  return { session, order, byId }
}

/**
 * Applies one patch to a state the caller owns alone, writing into its `order` and `byId` instead
 * of copying them, which `applyPatches` does once per call and makes a replay of N entries cost
 * O(N^2). Changed entries are still new objects. For the agent host's own copy only: the renderer
 * relies on the structural sharing of `applyPatches` for its per-entry selectors.
 */
export function applyPatchInPlace(state: ThreadState, patch: Patch): ThreadState {
  switch (patch.op) {
    case 'entry.add':
      if (!patch.entry || !isValidEntryId(patch.entry.id)) return state
      if (!(patch.entry.id in state.byId)) state.order.push(patch.entry.id)
      state.byId[patch.entry.id] = patch.entry
      return state
    case 'entry.appendText': {
      if (!isValidEntryId(patch.id)) return state
      const entry = state.byId[patch.id]
      if (!entry) throw new UnknownEntryError(patch.id)
      state.byId[patch.id] = appendText(entry, patch.text)
      return state
    }
    case 'entry.appendOutput': {
      if (!isValidEntryId(patch.id)) return state
      const entry = state.byId[patch.id]
      if (!entry) throw new UnknownEntryError(patch.id)
      state.byId[patch.id] = appendToolOutput(entry, patch.text)
      return state
    }
    case 'entry.update': {
      if (!isValidEntryId(patch.id)) return state
      const entry = state.byId[patch.id]
      if (!entry) throw new UnknownEntryError(patch.id)
      state.byId[patch.id] = updatedEntry(entry, patch.changes)
      return state
    }
    case 'session.update':
      return { ...state, session: { ...state.session, ...patch.changes } }
    case 'thread.reset':
      return { session: state.session, order: [], byId: {} }
    case 'thread.truncate': {
      const at = patch.id in state.byId ? state.order.indexOf(patch.id) : -1
      if (at < 0) throw new UnknownEntryError(patch.id)
      for (const id of state.order.splice(at)) delete state.byId[id]
      return state
    }
  }
}

/** 流式命令输出在线程中保留的最大字符数，超出后仅保留末尾窗口并在开头加省略行。 */
export const TOOL_OUTPUT_LIMIT = 64 * 1024

/** 按 64 KiB 滑窗截断命令输出文本，超长时在开头加 `…\n`。 */
export function cutToolOutput(text: string): string {
  return text.length > TOOL_OUTPUT_LIMIT
    ? `…\n${text.slice(text.length - TOOL_OUTPUT_LIMIT)}`
    : text
}

/**
 * A run of backticks that opens or closes a fence. The indent stays on its own line: with `\s*` each
 * blank line would read all the blank lines after it, seconds for one output of nothing else.
 */
export const OUTPUT_FENCE_RUN = /^[^\S\n\r\u2028\u2029]*(`{3,})/gm

/** 将命令输出包装成围栏代码块，围栏反引号数严格大于正文内最长的连续反引号。 */
export function fenceToolOutput(text: string): string {
  let longest = 2
  for (const match of text.matchAll(OUTPUT_FENCE_RUN)) longest = Math.max(longest, match[1]!.length)
  const fence = '`'.repeat(longest + 1)
  return `${fence}\n${text.replace(/\n$/, '')}\n${fence}`
}

/**
 * 裁剪单条 `entry.appendOutput` 的增量文本：
 * 若增量本身已超过 `TOOL_OUTPUT_LIMIT + 1`，仅保留末尾 `TOOL_OUTPUT_LIMIT + 1` 字符，
 * 确保应用到任意已有输出后都会触发 64 KiB 截断并得到逐字节等价的末尾窗口。
 */
export function trimToolOutputDelta(text: string): string {
  const cap = TOOL_OUTPUT_LIMIT + 1
  return text.length > cap ? text.slice(text.length - cap) : text
}

/** 清除工具输出块上的内部拼接元数据（`trailingNewline`），用于向旧设备降级输出标准内容。 */
export function stripToolOutputMeta(content: readonly ToolContent[]): ToolContent[] {
  let changed = false
  const cleaned = content.map((item) => {
    if (item.type === 'markdown' && item.trailingNewline !== undefined) {
      changed = true
      return { type: 'markdown' as const, markdown: item.markdown }
    }
    return item
  })
  return changed ? cleaned : [...content]
}

/** 从围栏代码块还原原始正文；若不是完整围栏结构则原样返回。 */
export function unwrapFencedOutput(markdown: string): string {
  const open = /^(`{3,})\n/.exec(markdown)
  if (!open) return markdown
  const fence = open[1]!
  const suffix = `\n${fence}`
  if (!markdown.endsWith(suffix) || markdown.length < open[0].length + suffix.length) {
    return markdown
  }
  return markdown.slice(open[0].length, markdown.length - suffix.length)
}

/** 将增量命令输出片段追加到工具条目的最后一个 markdown 围栏块，维护 64 KiB 尾窗。 */
export function appendToolOutput(entry: ThreadEntry, text: string): ThreadEntry {
  if (entry.kind !== 'tool') {
    throw new Error(`entry.appendOutput does not apply to ${entry.kind} entries`)
  }
  if (text === '') return entry
  const last = entry.content[entry.content.length - 1]
  if (last?.type === 'markdown') {
    const prev = unwrapFencedOutput(last.markdown) + (last.trailingNewline ? '\n' : '')
    const next = cutToolOutput(prev + text)
    const item: ToolContent = {
      type: 'markdown',
      markdown: fenceToolOutput(next),
      ...(next.endsWith('\n') ? { trailingNewline: true } : {}),
    }
    return { ...entry, content: [...entry.content.slice(0, -1), item] }
  }
  const next = cutToolOutput(text)
  const item: ToolContent = {
    type: 'markdown',
    markdown: fenceToolOutput(next),
    ...(next.endsWith('\n') ? { trailingNewline: true } : {}),
  }
  return { ...entry, content: [...entry.content, item] }
}

const textLineages = new WeakMap<ThreadEntry, symbol>()

/**
 * Returns a token shared across consecutive `entry.appendText` updates of the same entry.
 * Replacements (`entry.update` changing text, `entry.add`, or snapshots) produce a new token.
 */
export function entryTextLineage(entry: ThreadEntry): symbol {
  let token = textLineages.get(entry)
  if (!token) {
    token = Symbol('entry-text-lineage')
    textLineages.set(entry, token)
  }
  return token
}

function updatedEntry(prev: ThreadEntry, changes: EntryChanges): ThreadEntry {
  const next = { ...prev, ...changes } as ThreadEntry
  // JSON drops undefined fields, so both appliers clear the failed answer on rollback.
  if (
    prev.kind === 'genui' &&
    prev.status === 'submitted' &&
    next.kind === 'genui' &&
    next.status === 'active'
  ) {
    delete next.submission
    delete next.device
  }
  if (
    (prev.kind === 'agent' || prev.kind === 'thought') &&
    (!('markdown' in changes) || changes.markdown === prev.markdown)
  ) {
    textLineages.set(next, entryTextLineage(prev))
  } else if (
    prev.kind === 'compaction' &&
    (!('summary' in changes) || changes.summary === prev.summary)
  ) {
    textLineages.set(next, entryTextLineage(prev))
  }
  return next
}

function appendText(entry: ThreadEntry, text: string): ThreadEntry {
  const lineage = entryTextLineage(entry)
  let next: ThreadEntry
  switch (entry.kind) {
    case 'agent':
    case 'thought':
      next = { ...entry, markdown: entry.markdown + text }
      break
    case 'compaction':
      next = { ...entry, summary: entry.summary + text }
      break
    default:
      throw new Error(`entry.appendText does not apply to ${entry.kind} entries`)
  }
  textLineages.set(next, lineage)
  return next
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const BLOB = /^[0-9a-f]{64}$/

function isContentRef(value: unknown): value is ContentRef {
  if (!isRecord(value)) return false
  switch (value.kind) {
    case 'image':
      return (
        typeof value.mimeType === 'string' &&
        (typeof value.data === 'string' ||
          (typeof value.blob === 'string' && BLOB.test(value.blob)))
      )
    case 'audio':
    case 'video':
      return (
        typeof value.mimeType === 'string' &&
        typeof value.data === 'string' &&
        typeof value.size === 'number' &&
        (value.name === null || typeof value.name === 'string')
      )
    case 'link':
      return typeof value.uri === 'string' && typeof value.name === 'string'
    case 'terminal':
      return typeof value.terminalId === 'string' && typeof value.name === 'string'
    case 'page':
      return typeof value.tabId === 'string' && typeof value.name === 'string'
    case 'device':
      return typeof value.deviceId === 'string' && typeof value.name === 'string'
    case 'plugin':
      return (
        typeof value.pluginId === 'string' &&
        typeof value.source === 'string' &&
        typeof value.item === 'string' &&
        typeof value.word === 'string' &&
        typeof value.name === 'string'
      )
    case 'attachment':
      return isAttachment(value.attachment)
    case 'unsupported':
      return typeof value.label === 'string'
    default:
      return false
  }
}

const ATTACHMENT_TYPES = new Set(['image', 'file', 'folder', 'text'])
const SENT_AS = new Set(['image', 'embedded', 'linked', 'inline'])
const isStringOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === 'string'

export function isAttachment(value: unknown): value is Attachment {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.type === 'string' &&
    ATTACHMENT_TYPES.has(value.type) &&
    typeof value.name === 'string' &&
    isStringOrNull(value.uri) &&
    isStringOrNull(value.mimeType) &&
    (value.size === null || typeof value.size === 'number') &&
    (value.sent === null || (typeof value.sent === 'string' && SENT_AS.has(value.sent))) &&
    isStringOrNull(value.thumb) &&
    isStringOrNull(value.blob) &&
    (value.animated === undefined || value.animated === true) &&
    (value.browserNote === undefined ||
      (value.type === 'image' && isBrowserNote(value.browserNote))) &&
    (value.browserCapture === undefined ||
      (value.type === 'image' && value.browserCapture === true))
  )
}

function isCommandOrigin(value: unknown): value is CommandOrigin {
  if (!isRecord(value)) return false
  if (value.kind === 'user') return true
  return (
    value.kind === 'plugin' &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.title === 'string'
  )
}

function isCommandRun(value: unknown): value is CommandRun {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.sent === 'string' &&
    isCommandOrigin(value.origin)
  )
}

export function isUserContent(value: unknown): value is UserContent {
  if (!isRecord(value)) return false
  if (value.type === 'text') {
    return (
      typeof value.text === 'string' && (value.command === undefined || isCommandRun(value.command))
    )
  }
  return value.type === 'ref' && isContentRef(value.ref)
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** 计算结构化 hunk 文本覆盖的逻辑行数（空串为 0，非空串剥离单个末尾 `\n` 后按 `\n` 计数）。 */
function diffHunkLineCount(text: string): number {
  if (text === '') return 0
  const body = text.endsWith('\n') ? text.slice(0, -1) : text
  let count = 1
  for (let i = 0; i < body.length; i++) {
    if (body.charCodeAt(i) === 10) count++
  }
  return count
}

/** 校验单个结构化 Diff Hunk 是否满足协议约束。 */
export function isDiffHunk(value: unknown): value is DiffHunk {
  return (
    isRecord(value) &&
    isPositiveSafeInt(value.oldStart) &&
    isPositiveSafeInt(value.newStart) &&
    typeof value.oldText === 'string' &&
    typeof value.newText === 'string' &&
    (value.atStart === undefined || typeof value.atStart === 'boolean') &&
    (value.atEnd === undefined || typeof value.atEnd === 'boolean')
  )
}

/** 校验多 Hunk 列表：至少 2 项、元素合法、按旧/新行号严格递增且互不重叠、首尾边界标志位置合法。 */
function isValidDiffHunkList(value: unknown): value is DiffHunk[] {
  if (!Array.isArray(value) || value.length < 2) return false
  for (let i = 0; i < value.length; i++) {
    const hunk = value[i]
    if (!isDiffHunk(hunk)) return false
    if (hunk.atStart === true && i !== 0) return false
    if (hunk.atEnd === true && i !== value.length - 1) return false
    if (i > 0) {
      const prev = value[i - 1] as DiffHunk
      const prevOldEnd = prev.oldStart + diffHunkLineCount(prev.oldText)
      const prevNewEnd = prev.newStart + diffHunkLineCount(prev.newText)
      if (hunk.oldStart <= prev.oldStart || hunk.oldStart < prevOldEnd) return false
      if (hunk.newStart <= prev.newStart || hunk.newStart < prevNewEnd) return false
    }
  }
  return true
}

export function isToolContent(value: unknown): value is ToolContent {
  if (!isRecord(value)) return false
  switch (value.type) {
    case 'markdown':
      return (
        typeof value.markdown === 'string' &&
        (value.trailingNewline === undefined || typeof value.trailingNewline === 'boolean')
      )
    case 'diff': {
      if (
        typeof value.path !== 'string' ||
        typeof value.newText !== 'string' ||
        (value.oldText !== null && typeof value.oldText !== 'string')
      ) {
        return false
      }
      if (value.oldLineCount !== undefined && !isNonNegativeSafeInt(value.oldLineCount)) {
        return false
      }
      if (value.newLineCount !== undefined && !isNonNegativeSafeInt(value.newLineCount)) {
        return false
      }
      if (value.atStart !== undefined && typeof value.atStart !== 'boolean') return false
      if (value.atEnd !== undefined && typeof value.atEnd !== 'boolean') return false
      if (
        value.beforeUnknown !== undefined &&
        (value.beforeUnknown !== true || value.oldText !== null)
      )
        return false
      if (
        value.oldEol !== undefined &&
        (value.oldText === null ||
          typeof value.oldEol !== 'string' ||
          !/^(?:crlf|(?:[1-9]\d*[cl])+)$/.test(value.oldEol))
      )
        return false

      const hasInlineRange = value.oldStart !== undefined || value.newStart !== undefined
      const hasInlineBoundary = value.atStart !== undefined || value.atEnd !== undefined
      const hasHunks = value.hunks !== undefined

      if (hasHunks) {
        // 多 Hunk 形态与外层单 Hunk 字段互斥，且外层 oldText/newText 必须固定为 ''。
        if (hasInlineRange || hasInlineBoundary) return false
        if (value.oldText !== '' || value.newText !== '') return false
        return isValidDiffHunkList(value.hunks)
      }

      if (hasInlineRange || hasInlineBoundary) {
        // 单 Hunk 内联形态要求 oldStart/newStart 成对合法，且编辑操作 oldText 不可为 null。
        if (!isPositiveSafeInt(value.oldStart) || !isPositiveSafeInt(value.newStart)) return false
        if (value.oldText === null) return false
      }

      return true
    }
    case 'ref':
      return isContentRef(value.ref)
    default:
      return false
  }
}

function isMemoryWriteStatus(value: unknown): value is MemoryWriteStatus {
  return (
    value === 'written' ||
    value === 'undone' ||
    value === 'proposed' ||
    value === 'accepted' ||
    value === 'declined'
  )
}

function isMemoryDraft(value: unknown): value is MemoryDraft {
  return (
    isRecord(value) &&
    typeof value.title === 'string' &&
    typeof value.description === 'string' &&
    typeof value.body === 'string'
  )
}

function isProblemReportOutcome(value: unknown): value is ProblemReportOutcome {
  if (!isRecord(value)) return false
  if (value.kind === 'sent') return typeof value.reportId === 'string'
  return value.kind === 'saved' || value.kind === 'skipped'
}

function isConfigWarningSource(value: unknown): value is ConfigWarningSource {
  return (
    isRecord(value) &&
    typeof value.path === 'string' &&
    (value.layer === undefined || typeof value.layer === 'string') &&
    (value.line === undefined ||
      (typeof value.line === 'number' && Number.isInteger(value.line) && value.line >= 1)) &&
    (value.column === undefined ||
      (typeof value.column === 'number' && Number.isInteger(value.column) && value.column >= 1))
  )
}

function isConfigWarningDetail(value: unknown): value is ConfigWarningDetail {
  return (
    isRecord(value) &&
    value.agent === 'codex' &&
    (value.impact === undefined ||
      value.impact === 'deprecated' ||
      value.impact === 'ignored' ||
      value.impact === 'invalid') &&
    (value.sources === undefined || isListOf(value.sources, isConfigWarningSource)) &&
    (value.details === undefined || typeof value.details === 'string') &&
    (value.docsUrl === undefined || typeof value.docsUrl === 'string')
  )
}

const isListOf = <T>(value: unknown, guard: (item: unknown) => item is T): value is T[] =>
  Array.isArray(value) && value.every(guard)

function isBotSshAccessOutcome(value: unknown): value is BotSshAccessOutcome {
  if (!isRecord(value)) return false
  if (value.decision === 'allow_once' || value.decision === 'allow_permanent') {
    return value.level === 'read' || value.level === 'exec'
  }
  return value.decision === 'decline' || value.decision === 'expired' || value.decision === 'ended'
}

function isSurfaceAccessUploadFile(value: unknown): value is SurfaceAccessUploadFile {
  return (
    isRecord(value) &&
    typeof value.path === 'string' &&
    typeof value.name === 'string' &&
    typeof value.size === 'number' &&
    Number.isFinite(value.size) &&
    value.size >= 0
  )
}

function isSurfaceAccessBrowserUpload(value: unknown): value is SurfaceAccessBrowserUpload {
  return (
    isRecord(value) &&
    typeof value.url === 'string' &&
    Array.isArray(value.files) &&
    value.files.length > 0 &&
    value.files.every(isSurfaceAccessUploadFile)
  )
}

export function isToolAutoReview(value: unknown): value is ToolAutoReview {
  if (!isRecord(value)) return false
  if (value.decision !== 'approved' && value.decision !== 'escalated') return false
  if (value.mode !== undefined && typeof value.mode !== 'string') return false
  if (value.trigger !== undefined) {
    if (!isRecord(value.trigger) || typeof value.trigger.type !== 'string') return false
    if (value.trigger.detail !== undefined && typeof value.trigger.detail !== 'string') return false
  }
  return true
}

function isPendingPermissionMcpTool(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.server === 'string' &&
    value.server.trim().length > 0 &&
    typeof value.tool === 'string' &&
    value.tool.trim().length > 0
  )
}

/**
 * Whether a value has the shape of a thread entry: a known kind, an id, and the fields the
 * renderer reads without checking. Entries read back from disk pass through it.
 */
export function isThreadEntry(value: unknown): value is ThreadEntry {
  if (!isRecord(value) || !isValidEntryId(value.id)) return false
  switch (value.kind) {
    case 'user':
      return (
        isListOf(value.content, isUserContent) &&
        isValidUserRefAndQuickReply(value) &&
        (value.attached === undefined || isListOf(value.attached, isPluginAttached)) &&
        (value.rewritten === undefined || isPluginRewritten(value.rewritten)) &&
        (value.channel === undefined || parseFromChannel(value.channel) !== undefined)
      )
    case 'session_message':
      return isListOf(value.content, isUserContent)
    case 'agent':
      return (
        typeof value.markdown === 'string' &&
        isListOf(value.attachments, isContentRef) &&
        typeof value.streaming === 'boolean'
      )
    case 'thought':
      return typeof value.markdown === 'string' && typeof value.streaming === 'boolean'
    case 'tool':
      return (
        typeof value.title === 'string' &&
        typeof value.toolKind === 'string' &&
        typeof value.status === 'string' &&
        isListOf(value.content, isToolContent) &&
        isListOf(value.locations, isRecord) &&
        (value.description === undefined || typeof value.description === 'string') &&
        (value.undone === undefined || typeof value.undone === 'boolean') &&
        (value.subtask === undefined || isExternalSubtask(value.subtask)) &&
        (value.autoReview === undefined || isToolAutoReview(value.autoReview)) &&
        (value.drawing === undefined || isToolDrawing(value.drawing)) &&
        (value.drawingOf === undefined || typeof value.drawingOf === 'string') &&
        (value.permission == null ||
          (isRecord(value.permission) &&
            isListOf(value.permission.options, isRecord) &&
            (value.permission.autoReview === undefined ||
              isToolAutoReview(value.permission.autoReview)) &&
            (value.permission.mcpTool === undefined ||
              isPendingPermissionMcpTool(value.permission.mcpTool))))
      )
    case 'subagent':
      return typeof value.sessionId === 'string'
    case 'session_started':
      return (
        typeof value.sessionId === 'string' &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'plan':
      return (
        isListOf(value.items, isRecord) &&
        (value.updatedAt === undefined || typeof value.updatedAt === 'number')
      )
    case 'notice':
      return (
        typeof value.severity === 'string' &&
        typeof value.title === 'string' &&
        (value.description === undefined || typeof value.description === 'string') &&
        (value.cause === undefined ||
          value.cause === 'agent_stopped' ||
          value.cause === 'out_of_credit' ||
          value.cause === 'turn_failed' ||
          value.cause === 'protocol_conversion_failed' ||
          value.cause === 'reports_paused' ||
          value.cause === 'update_resumed' ||
          value.cause === 'update_resume_blocked' ||
          value.cause === 'imported_resumable' ||
          value.cause === 'imported_replica' ||
          value.cause === 'workflow_approved') &&
        (value.workflow === undefined || isApprovedWorkflowNotice(value.workflow)) &&
        (value.model === undefined || typeof value.model === 'string') &&
        (value.after === undefined || value.after === null || typeof value.after === 'string') &&
        (value.configWarning === undefined || isConfigWarningDetail(value.configWarning)) &&
        (value.providerKey === undefined ||
          (isRecord(value.providerKey) &&
            (value.providerKey.providerId === null ||
              typeof value.providerKey.providerId === 'string'))) &&
        (value.dismissed === undefined || typeof value.dismissed === 'boolean') &&
        (value.restarted === undefined || value.restarted === true) &&
        (value.runsOn === undefined ||
          (isRecord(value.runsOn) &&
            (value.runsOn.providerId === null || typeof value.runsOn.providerId === 'string')))
      )
    case 'compaction':
      return (
        typeof value.status === 'string' &&
        typeof value.summary === 'string' &&
        (value.trigger === undefined || typeof value.trigger === 'string')
      )
    case 'turn_end':
      return (
        typeof value.stopReason === 'string' &&
        typeof value.durationMs === 'number' &&
        (value.after === undefined || value.after === null || typeof value.after === 'string') &&
        (value.used === undefined || typeof value.used === 'number') &&
        (value.usage === undefined || isTurnUsage(value.usage)) &&
        (value.model === undefined || typeof value.model === 'string') &&
        (value.providerId === undefined || typeof value.providerId === 'string') &&
        (value.agentId === undefined || isAgentId(value.agentId))
      )
    case 'takeover':
      return (
        isAgentId(value.agentId) &&
        typeof value.turns === 'number' &&
        typeof value.omitted === 'number' &&
        typeof value.carried === 'string' &&
        (value.summarize === undefined || typeof value.summarize === 'boolean') &&
        (value.roleTitle === undefined || typeof value.roleTitle === 'string') &&
        (value.clearedRoleTitle === undefined || typeof value.clearedRoleTitle === 'string') &&
        (value.atLimit === undefined || isAtLimitTakeoverDetails(value.atLimit)) &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'git':
      return (
        (value.event === 'commit'
          ? isListOf(value.commits, isRecord)
          : typeof value.event === 'string') &&
        (value.after === undefined || value.after === null || typeof value.after === 'string')
      )
    case 'artifact':
      return (
        typeof value.artifactId === 'string' &&
        typeof value.title === 'string' &&
        ARTIFACT_ACTIONS.has(value.action as string) &&
        (value.version === null || typeof value.version === 'number') &&
        typeof value.writes === 'number' &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'browser_origin':
      return (
        Number.isSafeInteger(value.requestId) &&
        typeof value.origin === 'string' &&
        (value.decision === null ||
          value.decision === 'session' ||
          value.decision === 'project' ||
          value.decision === 'deny' ||
          value.decision === 'timeout') &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'control_ask':
      return (
        isControlSurface(value.surface) &&
        isControlStep(value.step) &&
        (value.target === null || typeof value.target === 'string') &&
        typeof value.reason === 'string' &&
        (value.outcome === null || value.outcome === 'ended' || isControlOutcome(value.outcome)) &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'control_note':
      return (
        isControlSurface(value.surface) &&
        ((value.event === 'handed_back' && typeof value.durationMs === 'number') ||
          (value.event === 'paused' && typeof value.app === 'string') ||
          (value.event === 'used' && typeof value.name === 'string')) &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'device_access':
      return (
        typeof value.deviceId === 'string' &&
        typeof value.deviceName === 'string' &&
        (value.decision === null ||
          value.decision === 'session' ||
          value.decision === 'always' ||
          value.decision === 'deny' ||
          value.decision === 'timeout') &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'surface_access':
      return (
        (value.surface === 'terminal' || value.surface === 'browser') &&
        typeof value.targetId === 'string' &&
        (value.rename === undefined || typeof value.rename === 'string') &&
        (value.browserTarget === undefined || value.browserTarget === true) &&
        (value.browserUpload === undefined || isSurfaceAccessBrowserUpload(value.browserUpload)) &&
        typeof value.targetName === 'string' &&
        (value.decision === null ||
          value.decision === 'allow' ||
          value.decision === 'deny' ||
          value.decision === 'timeout') &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'computer_app':
      return isComputerAppEntryFields(value)
    case 'memory':
      return (
        (value.layer === 'global' || value.layer === 'project' || value.layer === 'bot') &&
        (value.action === 'remember' || value.action === 'update' || value.action === 'forget') &&
        (value.memoryId === null || typeof value.memoryId === 'string') &&
        typeof value.title === 'string' &&
        isMemoryWriteStatus(value.status) &&
        (value.undo === null || typeof value.undo === 'string') &&
        (value.draft === null || isMemoryDraft(value.draft)) &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'problem_report':
      return (
        typeof value.title === 'string' &&
        typeof value.details === 'string' &&
        (value.error === null || typeof value.error === 'string') &&
        typeof value.at === 'number' &&
        (value.outcome === null || isProblemReportOutcome(value.outcome)) &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'market_publish':
      return (
        (value.action === 'publish' || value.action === 'unlist' || value.action === 'delete') &&
        isRecord(value.item) &&
        typeof value.item.name === 'string' &&
        typeof value.item.slug === 'string' &&
        typeof value.item.kind === 'string' &&
        (value.version === null || typeof value.version === 'string') &&
        (value.previous === null || typeof value.previous === 'string') &&
        typeof value.installs === 'number' &&
        (value.notes === null || typeof value.notes === 'string') &&
        isListOf(value.adds, isRecord) &&
        isListOf(value.runs, (item): item is string => typeof item === 'string') &&
        typeof value.folder === 'string' &&
        isListOf(value.files, isRecord) &&
        typeof value.bytes === 'number' &&
        (value.changes === null || isListOf(value.changes, isRecord)) &&
        (value.publisher === null || isRecord(value.publisher)) &&
        (value.outcome === null ||
          (isRecord(value.outcome) && typeof value.outcome.kind === 'string')) &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'computer_setup':
      return (
        Number.isSafeInteger(value.requestId) &&
        Array.isArray(value.steps) &&
        value.steps.every(isComputerSetupStep) &&
        Array.isArray(value.done) &&
        value.done.every(isComputerSetupStep) &&
        (value.outcome === null ||
          value.outcome === 'ready' ||
          value.outcome === 'declined' ||
          value.outcome === 'timeout') &&
        (value.workSessionId === undefined || typeof value.workSessionId === 'string') &&
        (value.workSessionTitle === undefined || typeof value.workSessionTitle === 'string') &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'file_access':
      return (
        (value.source === 'tool' || value.source === 'fallback') &&
        Number.isSafeInteger(value.requestId) &&
        Array.isArray(value.paths) &&
        value.paths.every((p) => typeof p === 'string') &&
        isFileAccessMode(value.access) &&
        typeof value.reason === 'string' &&
        typeof value.hasDirectory === 'boolean' &&
        (value.outcome === null || isFileAccessOutcome(value.outcome)) &&
        (value.copied === undefined ||
          (Array.isArray(value.copied) && value.copied.every(isFileAccessCopiedFile))) &&
        (value.reopened === undefined || typeof value.reopened === 'boolean') &&
        (value.dismissed === undefined || typeof value.dismissed === 'boolean') &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'routine_change':
      return (
        (value.action === 'create' ||
          value.action === 'update' ||
          value.action === 'delete' ||
          value.action === 'run') &&
        (value.routineId === null || typeof value.routineId === 'string') &&
        isRoutineCardFields(value.routine) &&
        (value.before === null || isRoutineCardFields(value.before)) &&
        (value.sessions === null || typeof value.sessions === 'number') &&
        typeof value.expiresAt === 'number' &&
        (value.outcome === null || isRoutineChangeOutcome(value.outcome)) &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'mcp_change':
      return (
        (value.action === 'add' || value.action === 'switch') &&
        (value.server === null || isMcpAddServer(value.server)) &&
        isListOf(value.items, isMcpSwitchItem) &&
        (value.restore === null || isListOf(value.restore, isMcpRestore)) &&
        (value.bot === undefined || isBotToolReceipt(value.bot)) &&
        typeof value.expiresAt === 'number' &&
        (value.outcome === null || isMcpChangeOutcome(value.outcome)) &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'extension_change':
      return (
        (value.action === 'install' || value.action === 'switch') &&
        (value.install === null || isExtensionInstallPreview(value.install)) &&
        isListOf(value.items, isExtensionSwitchItem) &&
        (value.restore === null || isListOf(value.restore, isExtensionRestore)) &&
        (value.bot === undefined || isBotToolReceipt(value.bot)) &&
        typeof value.expiresAt === 'number' &&
        (value.outcome === null || isExtensionChangeOutcome(value.outcome)) &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'bot_change':
      return (
        (value.action === 'create' ||
          value.action === 'update' ||
          value.action === 'delete' ||
          value.action === 'role_edit') &&
        (value.botId === null || typeof value.botId === 'string') &&
        isBotCardFields(value.bot) &&
        (value.before === null || isBotCardFields(value.before)) &&
        (value.sessions === null || typeof value.sessions === 'number') &&
        (value.proposer === undefined || isBotProposerInfo(value.proposer)) &&
        typeof value.expiresAt === 'number' &&
        (value.outcome === null || isBotChangeOutcome(value.outcome)) &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'bot_target_access':
      return (
        typeof value.botId === 'string' &&
        typeof value.botName === 'string' &&
        typeof value.botHandle === 'string' &&
        (value.hostId === null || typeof value.hostId === 'string') &&
        typeof value.hostName === 'string' &&
        (value.platform === 'darwin' || value.platform === 'win32' || value.platform === 'linux') &&
        typeof value.online === 'boolean' &&
        typeof value.alreadyAuthorizedHost === 'boolean' &&
        (value.requestedProjectPath === null || typeof value.requestedProjectPath === 'string') &&
        (value.requestedProjectName === null || typeof value.requestedProjectName === 'string') &&
        (value.requestedFolder === undefined || typeof value.requestedFolder === 'boolean') &&
        (value.registerProjectOnly === undefined || value.registerProjectOnly === true) &&
        (value.unregisterProjectOnly === undefined || value.unregisterProjectOnly === true) &&
        !(value.registerProjectOnly === true && value.unregisterProjectOnly === true) &&
        (value.existingFolderGrantLevel === undefined ||
          isBotGrantLevel(value.existingFolderGrantLevel)) &&
        Array.isArray(value.availableProjects) &&
        value.availableProjects.every(
          (item) =>
            isRecord(item) && typeof item.path === 'string' && typeof item.name === 'string',
        ) &&
        Array.isArray(value.existingProjects) &&
        value.existingProjects.every((item) => typeof item === 'string') &&
        typeof value.reason === 'string' &&
        (value.level === undefined || isBotGrantLevel(value.level)) &&
        (value.handoff === undefined || isBotHandoffAsk(value.handoff)) &&
        typeof value.expiresAt === 'number' &&
        (value.outcome === null || isBotTargetAccessOutcome(value.outcome)) &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'bot_dispatch':
      return (
        typeof value.requestId === 'string' &&
        typeof value.botId === 'string' &&
        typeof value.title === 'string' &&
        (value.targetHostId === null || typeof value.targetHostId === 'string') &&
        typeof value.targetHostName === 'string' &&
        (value.targetPlatform === 'darwin' ||
          value.targetPlatform === 'win32' ||
          value.targetPlatform === 'linux') &&
        typeof value.projectPath === 'string' &&
        typeof value.projectName === 'string' &&
        isAgentId(value.agentId) &&
        (value.model === null || typeof value.model === 'string') &&
        (value.branch === null || typeof value.branch === 'string') &&
        isPermissionScope(value.scope) &&
        (value.sessionId === null || typeof value.sessionId === 'string') &&
        typeof value.status === 'string' &&
        (value.summary === null || typeof value.summary === 'string') &&
        (value.error === null || typeof value.error === 'string') &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'bot_work_request':
      return (
        typeof value.workSessionId === 'string' &&
        typeof value.workSessionTitle === 'string' &&
        isAgentId(value.workAgentId) &&
        (value.workHostId === null || typeof value.workHostId === 'string') &&
        (value.workHostName === null || typeof value.workHostName === 'string') &&
        typeof value.toolTitle === 'string' &&
        typeof value.toolKind === 'string' &&
        isListOf(value.locations, isRecord) &&
        (value.permission == null ||
          (isRecord(value.permission) &&
            isListOf(value.permission.options, isRecord) &&
            (value.permission.autoReview === undefined ||
              isToolAutoReview(value.permission.autoReview)) &&
            (value.permission.mcpTool === undefined ||
              isPendingPermissionMcpTool(value.permission.mcpTool)))) &&
        (value.permissionResult === null ||
          value.permissionResult === 'cancelled' ||
          value.permissionResult === 'withdrawn' ||
          isRecord(value.permissionResult)) &&
        (value.reason === undefined || typeof value.reason === 'string') &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'bot_handoff':
      return (
        typeof value.botId === 'string' &&
        typeof value.botName === 'string' &&
        typeof value.botHandle === 'string' &&
        (value.botSessionId === null || typeof value.botSessionId === 'string') &&
        typeof value.prompt === 'string' &&
        (value.status === 'sent' || value.status === 'completed' || value.status === 'failed') &&
        (value.summary === null || typeof value.summary === 'string') &&
        (value.dispatches === undefined || isListOf(value.dispatches, isBotHandoffDispatchRef)) &&
        (value.fromBot === undefined || value.fromBot === true) &&
        (value.title === undefined || typeof value.title === 'string') &&
        (value.endedAt === undefined || typeof value.endedAt === 'number') &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'bot_receipt':
      return (
        typeof value.botId === 'string' &&
        isListOf(value.jobs, isBotReceiptJob) &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'bot_notice':
      return (
        typeof value.botId === 'string' &&
        typeof value.requestId === 'string' &&
        isBotRequestSourceKind(value.sourceKind) &&
        typeof value.sourceLabel === 'string' &&
        (value.channelKey === undefined || typeof value.channelKey === 'string') &&
        (value.senderLabel === null || typeof value.senderLabel === 'string') &&
        typeof value.asked === 'string' &&
        isBotReceiptJob(value.job) &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'bot_ssh_access':
      return (
        typeof value.botId === 'string' &&
        typeof value.botName === 'string' &&
        typeof value.serverId === 'string' &&
        typeof value.alias === 'string' &&
        (value.name === undefined || typeof value.name === 'string') &&
        typeof value.endpoint === 'string' &&
        typeof value.production === 'boolean' &&
        (value.current === 'none' || value.current === 'read') &&
        (value.level === 'read' || value.level === 'exec') &&
        typeof value.reason === 'string' &&
        typeof value.expiresAt === 'number' &&
        (value.outcome === null || isBotSshAccessOutcome(value.outcome)) &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'bot_event':
      return (
        typeof value.botId === 'string' &&
        typeof value.botName === 'string' &&
        (value.event === 'paused' || value.event === 'resumed') &&
        typeof value.at === 'number' &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'bot_delivery':
      return (
        typeof value.botId === 'string' &&
        typeof value.requestId === 'string' &&
        typeof value.title === 'string' &&
        typeof value.projectName === 'string' &&
        typeof value.projectPath === 'string' &&
        (value.targetHostId === null || typeof value.targetHostId === 'string') &&
        (value.branch === null || typeof value.branch === 'string') &&
        (value.sessionId === null || typeof value.sessionId === 'string') &&
        parseBotDelivery(value.delivery) !== null &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'bot_channel_reply':
      return (
        typeof value.botId === 'string' &&
        typeof value.replyId === 'string' &&
        typeof value.channelKey === 'string' &&
        typeof value.channelTitle === 'string' &&
        (value.chatTitle === null || typeof value.chatTitle === 'string') &&
        (value.sendAs === null || typeof value.sendAs === 'string') &&
        (value.ask === null ||
          (isRecord(value.ask) &&
            typeof value.ask.text === 'string' &&
            (value.ask.senderLabel === null || typeof value.ask.senderLabel === 'string'))) &&
        typeof value.body === 'string' &&
        (value.files === undefined ||
          (Array.isArray(value.files) && value.files.every(isBotReplyFile))) &&
        (value.state === 'waiting' ||
          value.state === 'sent' ||
          value.state === 'kept' ||
          value.state === 'failed') &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'plugin_denial':
      return (
        typeof value.pluginId === 'string' &&
        typeof value.plugin === 'string' &&
        typeof value.request === 'string' &&
        typeof value.reason === 'string' &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'plugin_approval':
      return isPluginApproval(value)
    case 'remote_delegation':
      return (
        typeof value.delegationId === 'string' &&
        (value.phase === 'started' || value.phase === 'report') &&
        (value.targetHostId === null || typeof value.targetHostId === 'string') &&
        typeof value.targetHostName === 'string' &&
        (value.targetHostPlatform === undefined || typeof value.targetHostPlatform === 'string') &&
        typeof value.targetSessionId === 'string' &&
        (value.targetProjectPath === null || typeof value.targetProjectPath === 'string') &&
        (value.targetProjectName === null || typeof value.targetProjectName === 'string') &&
        isAgentId(value.targetAgentId) &&
        typeof value.targetAgentName === 'string' &&
        typeof value.targetTitle === 'string' &&
        (value.promptPreview === undefined || typeof value.promptPreview === 'string') &&
        (value.outcome === undefined ||
          value.outcome === 'completed' ||
          value.outcome === 'stopped' ||
          value.outcome === 'failed') &&
        (value.summary === undefined || typeof value.summary === 'string') &&
        (value.error === undefined || typeof value.error === 'string') &&
        typeof value.at === 'number' &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'task_delivery':
      return (
        typeof value.taskId === 'string' &&
        typeof value.title === 'string' &&
        (value.status === 'done' || value.status === 'dropped' || value.status === 'cancelled') &&
        typeof value.steps === 'number' &&
        typeof value.durationMs === 'number' &&
        isListOf(value.deliverables, isTaskDeliverable) &&
        (value.result === undefined || typeof value.result === 'string') &&
        (value.written === null || (isRecord(value.written) && isAgentId(value.written.agentId))) &&
        (value.publishAsked === undefined || typeof value.publishAsked === 'number') &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'settings_change':
      return (
        isListOf(value.items, isSettingChangeItem) &&
        typeof value.asked === 'boolean' &&
        (value.expiresAt === null || typeof value.expiresAt === 'number') &&
        (value.outcome === null || isSettingsChangeOutcome(value.outcome)) &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'ssh_access':
      return (
        Array.isArray(value.targets) &&
        (value.requestedLevel === 'read' || value.requestedLevel === 'exec') &&
        typeof value.reason === 'string' &&
        typeof value.expiresAt === 'number' &&
        (value.outcome === null || isRecord(value.outcome)) &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'ssh_exec':
      return (
        Array.isArray(value.targets) &&
        typeof value.command === 'string' &&
        typeof value.hasProduction === 'boolean' &&
        Array.isArray(value.highRiskMatches) &&
        typeof value.defaultCanary === 'boolean' &&
        typeof value.canaryTargetAlias === 'string' &&
        typeof value.fullAccessOverride === 'boolean' &&
        (value.expiresAt === null || typeof value.expiresAt === 'number') &&
        typeof value.phase === 'string' &&
        (value.outcome === null || isRecord(value.outcome)) &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'ssh_alert':
      return (
        (value.alertKind === 'host_key_mismatch' || value.alertKind === 'unverified_host') &&
        typeof value.serverId === 'string' &&
        typeof value.alias === 'string' &&
        typeof value.endpoint === 'string' &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'project_mcp':
      return (
        isListOf(
          value.servers,
          (item): item is DeclaredMcpServer =>
            isRecord(item) && typeof item.name === 'string' && typeof item.target === 'string',
        ) &&
        (value.items === undefined || isListOf(value.items, isDeclaredItem)) &&
        (value.files === undefined ||
          isListOf(value.files, (item): item is string => typeof item === 'string')) &&
        (value.selfRun === undefined ||
          isListOf(value.selfRun, (item): item is string => typeof item === 'string')) &&
        (value.instructions === undefined || typeof value.instructions === 'boolean') &&
        (value.folderTrust === undefined || typeof value.folderTrust === 'boolean') &&
        (value.notice === undefined || value.notice === true) &&
        (value.decision === null || isProjectAnswer(value.decision)) &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'project_hooks':
      return (
        isListOf(
          value.hooks,
          (item): item is DeclaredHook =>
            isRecord(item) && typeof item.event === 'string' && typeof item.target === 'string',
        ) &&
        (value.decision === null || isProjectAnswer(value.decision)) &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'genui':
      return (
        value.format === GENUI_FORMAT &&
        (value.mode === 'spec' || value.mode === 'html') &&
        typeof value.title === 'string' &&
        (value.interaction === 'passive' || value.interaction === 'blocking') &&
        (value.status === 'active' ||
          value.status === 'waiting' ||
          value.status === 'submitted' ||
          value.status === 'dismissed' ||
          value.status === 'error') &&
        (value.mode === 'spec'
          ? validateGenUiSpec(value.spec).ok
          : typeof value.html === 'string' && value.html.trim() !== '') &&
        (value.height === undefined ||
          (typeof value.height === 'number' &&
            Number.isFinite(value.height) &&
            value.height > 0)) &&
        (value.artifactId === undefined || typeof value.artifactId === 'string') &&
        validateGenUiState(value.state).ok &&
        (value.initialState === undefined || validateGenUiState(value.initialState).ok) &&
        (value.submission === undefined || isGenUiSubmission(value.submission)) &&
        (value.fallbackMarkdown === undefined || typeof value.fallbackMarkdown === 'string') &&
        (value.at === undefined || typeof value.at === 'number') &&
        (value.after === null || typeof value.after === 'string')
      )
    case 'decision':
      return (
        value.format === DECISION_FORMAT &&
        typeof value.version === 'number' &&
        Number.isSafeInteger(value.version) &&
        value.version >= 1 &&
        typeof value.title === 'string' &&
        typeof value.context === 'string' &&
        Array.isArray(value.options) &&
        value.options.length >= DECISION_LIMITS.minOptions &&
        value.options.length <= DECISION_LIMITS.maxOptions &&
        value.options.every(isDecisionOption) &&
        (value.compare === 'swipe' || value.compare === 'side' || value.compare === 'flip') &&
        typeof value.blocking === 'boolean' &&
        (value.status === 'waiting' ||
          value.status === 'answered' ||
          value.status === 'withdrawn' ||
          value.status === 'expired') &&
        (value.answer === null || isDecisionAnswer(value.answer)) &&
        (value.history === undefined ||
          (Array.isArray(value.history) && value.history.every(isDecisionSnapshot))) &&
        typeof value.fallbackMarkdown === 'string' &&
        (value.fallbackImages === undefined ||
          isListOf(
            value.fallbackImages,
            (item): item is DecisionFallbackImage =>
              isRecord(item) &&
              typeof item.optionId === 'string' &&
              typeof item.label === 'string' &&
              isContentRef(item.image),
          )) &&
        typeof value.at === 'number' &&
        (value.after === null || typeof value.after === 'string')
      )
    default:
      return false
  }
}

function isGenUiSubmission(value: unknown): value is GenUiSubmission {
  return (
    isRecord(value) &&
    typeof value.action === 'string' &&
    validateGenUiState(value.state).ok &&
    (value.payload === undefined || validateGenUiState(value.payload).ok) &&
    (value.summary === undefined || typeof value.summary === 'string') &&
    typeof value.submittedAt === 'number'
  )
}

const DECLARED_KINDS: ReadonlySet<unknown> = new Set([
  'hook',
  'plugin',
  'command',
  'env',
  'provider',
  'setting',
])

const isDeclaredItem = (value: unknown): value is DeclaredItem =>
  isRecord(value) && DECLARED_KINDS.has(value.kind) && typeof value.target === 'string'

const isProjectAnswer = (value: unknown): value is ProjectMcpAnswer | ProjectHooksAnswer =>
  value === 'use' || value === 'all' || value === 'skip' || value === 'timeout'

const isSettingScalar = (value: unknown): value is SettingScalar =>
  value === null ||
  typeof value === 'string' ||
  typeof value === 'number' ||
  typeof value === 'boolean'

const isSettingValue = (value: unknown): value is SettingChangeItem['from'] =>
  isRecord(value) && isSettingScalar(value.value) && typeof value.text === 'string'

function isSettingChangeItem(value: unknown): value is SettingChangeItem {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.place === 'string' &&
    typeof value.name === 'string' &&
    isSettingValue(value.from) &&
    isSettingValue(value.to) &&
    (value.warning === undefined || typeof value.warning === 'string') &&
    // Lines written before name `plugins`, which is no section now.
    typeof value.section === 'string' &&
    (value.item === null || typeof value.item === 'string') &&
    typeof value.row === 'string'
  )
}

function isSettingsChangeOutcome(value: unknown): value is SettingsChangeOutcome {
  if (!isRecord(value)) return false
  switch (value.kind) {
    case 'changed':
      return (
        (value.undone === undefined || value.undone === true) &&
        (value.stale === undefined || value.stale === true)
      )
    case 'declined':
    case 'expired':
    case 'ended':
      return true
    case 'failed':
      return typeof value.message === 'string'
    default:
      return false
  }
}

function isMcpAddValue(value: unknown): value is McpAddValue {
  if (!isRecord(value) || typeof value.name !== 'string') return false
  return value.state === 'reference'
    ? typeof value.reference === 'string'
    : value.state === 'unset' || value.state === 'fixed'
}

function isMcpAddServer(value: unknown): value is McpAddServer {
  return (
    isRecord(value) &&
    typeof value.serverId === 'string' &&
    typeof value.name === 'string' &&
    typeof value.title === 'string' &&
    (value.type === 'stdio' || value.type === 'http') &&
    (value.transport === null ||
      value.transport === 'streamable-http' ||
      value.transport === 'sse') &&
    typeof value.target === 'string' &&
    (typeof value.oauth === 'boolean' || value.oauth === null) &&
    isListOf(value.values, isMcpAddValue) &&
    (value.agents === 'all' || (Array.isArray(value.agents) && value.agents.every(isAgentId)))
  )
}

function isMcpSwitchItem(value: unknown): value is McpSwitchItem {
  return (
    isRecord(value) &&
    typeof value.serverId === 'string' &&
    typeof value.title === 'string' &&
    isMcpSwitchTarget(value.target) &&
    typeof value.from === 'boolean' &&
    typeof value.to === 'boolean'
  )
}

function isMcpCheckSummary(value: unknown): value is McpCheckSummary {
  if (!isRecord(value)) return false
  switch (value.state) {
    case 'connected':
      return typeof value.tools === 'number'
    case 'needs-sign-in':
    case 'project-only':
      return true
    case 'error':
      return typeof value.reason === 'string'
    default:
      return false
  }
}

function isMcpChangeOutcome(value: unknown): value is McpChangeOutcome {
  if (!isRecord(value)) return false
  switch (value.kind) {
    case 'done':
      return (
        (value.check === undefined || isMcpCheckSummary(value.check)) &&
        (value.undone === undefined || value.undone === true) &&
        (value.stale === undefined || value.stale === true)
      )
    case 'declined':
    case 'expired':
    case 'ended':
      return true
    case 'failed':
      return typeof value.message === 'string'
    default:
      return false
  }
}

const EXTENSION_KINDS = new Set<string>(['plugin', 'skill', 'theme', 'bot-template', 'role'])
const isExtensionKind = (value: unknown): value is ExtensionKind =>
  typeof value === 'string' && EXTENSION_KINDS.has(value)

function isExtensionAgents(value: unknown): value is 'all' | AgentId[] {
  return value === 'all' || (Array.isArray(value) && value.every(isAgentId))
}

function isExtensionInstallPreview(value: unknown): value is ExtensionInstallPreview {
  if (!isRecord(value)) return false
  if (
    !isExtensionKind(value.kind) ||
    (value.installedId !== null && typeof value.installedId !== 'string') ||
    (value.listingId !== null && typeof value.listingId !== 'string') ||
    typeof value.name !== 'string' ||
    typeof value.title !== 'string' ||
    (value.publisher !== null && typeof value.publisher !== 'string') ||
    !(
      value.trust === 'official' ||
      value.trust === 'verified' ||
      value.trust === 'community' ||
      value.trust === 'private' ||
      value.trust === 'external'
    ) ||
    !(
      value.sourceKind === 'kettu' ||
      value.sourceKind === 'catalog' ||
      value.sourceKind === 'github' ||
      value.sourceKind === 'local'
    ) ||
    typeof value.sourceLabel !== 'string' ||
    !(value.risk === 'low' || value.risk === 'caution' || value.risk === 'high')
  ) {
    return false
  }
  if (value.activate !== undefined && typeof value.activate !== 'boolean') return false
  if (value.agents !== undefined && !isExtensionAgents(value.agents)) return false
  if (
    value.runtimeTier !== undefined &&
    value.runtimeTier !== 1 &&
    value.runtimeTier !== 2 &&
    value.runtimeTier !== 3
  ) {
    return false
  }
  if (value.counts !== undefined) {
    if (!isRecord(value.counts)) return false
    for (const v of Object.values(value.counts)) {
      if (v !== undefined && typeof v !== 'number') return false
    }
  }
  if (
    value.servers !== undefined &&
    (!Array.isArray(value.servers) ||
      !value.servers.every(
        (s) =>
          isRecord(s) &&
          typeof s.name === 'string' &&
          (s.type === 'stdio' || s.type === 'streamable-http' || s.type === 'sse') &&
          typeof s.runs === 'string',
      ))
  ) {
    return false
  }
  if (value.hasScript !== undefined && typeof value.hasScript !== 'boolean') return false
  if (
    value.permissions !== undefined &&
    (!Array.isArray(value.permissions) ||
      !value.permissions.every(
        (p) =>
          isRecord(p) &&
          typeof p.permission === 'string' &&
          (p.risk === 'normal' || p.risk === 'caution' || p.risk === 'high'),
      ))
  ) {
    return false
  }
  if (value.hasHooks !== undefined && typeof value.hasHooks !== 'boolean') return false
  if (
    value.allowedTools !== undefined &&
    (!Array.isArray(value.allowedTools) || !value.allowedTools.every((t) => typeof t === 'string'))
  ) {
    return false
  }
  if (value.rolePreview !== undefined && typeof value.rolePreview !== 'string') return false
  if (value.suggestedTools !== undefined && !isTemplateSuggestedTools(value.suggestedTools))
    return false
  return true
}

function isExtensionSwitchItem(value: unknown): value is ExtensionSwitchItem {
  return (
    isRecord(value) &&
    isExtensionKind(value.kind) &&
    typeof value.id === 'string' &&
    typeof value.title === 'string' &&
    (value.field === 'enabled' || value.field === 'agents' || value.field === 'theme') &&
    (typeof value.from === 'string' || typeof value.from === 'boolean') &&
    (typeof value.to === 'string' || typeof value.to === 'boolean')
  )
}

function isExtensionRestore(value: unknown): value is ExtensionRestore {
  if (!isRecord(value)) return false
  switch (value.kind) {
    case 'uninstall_plugin':
      return typeof value.pluginId === 'string' && typeof value.installedAt === 'number'
    case 'uninstall_skill':
      return (
        typeof value.skillId === 'string' &&
        typeof value.skillName === 'string' &&
        isExtensionAgents(value.agents)
      )
    case 'uninstall_theme':
      return (
        typeof value.themeId === 'string' &&
        (value.previousThemeId === null || typeof value.previousThemeId === 'string')
      )
    case 'remove_bot_template':
    case 'uninstall_role':
    case 'role_enabled':
      return isTemplateExtensionRestore(value)
    case 'plugin_enabled':
      return (
        typeof value.pluginId === 'string' &&
        typeof value.from === 'boolean' &&
        typeof value.to === 'boolean'
      )
    case 'plugin_agents':
      return (
        typeof value.pluginId === 'string' &&
        isExtensionAgents(value.from) &&
        isExtensionAgents(value.to)
      )
    case 'skill_enabled':
      return (
        typeof value.skillId === 'string' &&
        typeof value.from === 'boolean' &&
        typeof value.to === 'boolean'
      )
    case 'skill_agents':
      return (
        typeof value.skillId === 'string' &&
        isExtensionAgents(value.from) &&
        isExtensionAgents(value.to)
      )
    case 'builtin_skill_enabled':
      return (
        typeof value.skillName === 'string' &&
        typeof value.from === 'boolean' &&
        typeof value.to === 'boolean'
      )
    case 'theme_active':
      return typeof value.from === 'string' && typeof value.to === 'string'
    default:
      return false
  }
}

function isExtensionChangeOutcome(value: unknown): value is ExtensionChangeOutcome {
  if (!isRecord(value)) return false
  switch (value.kind) {
    case 'done':
      return (
        (value.needsSetup === undefined ||
          (Array.isArray(value.needsSetup) &&
            value.needsSetup.every((k) => typeof k === 'string'))) &&
        (value.undone === undefined || value.undone === true) &&
        (value.stale === undefined || value.stale === true)
      )
    case 'declined':
    case 'expired':
    case 'ended':
      return true
    case 'failed':
      return typeof value.message === 'string'
    default:
      return false
  }
}

function isRoutineCardFields(value: unknown): value is RoutineCardFields {
  return (
    isRecord(value) &&
    typeof value.name === 'string' &&
    typeof value.prompt === 'string' &&
    isSchedule(value.schedule) &&
    (value.projectPath === null || typeof value.projectPath === 'string') &&
    (value.readRoots === undefined ||
      (Array.isArray(value.readRoots) &&
        value.readRoots.length <= ROUTINE_READ_ROOTS_LIMIT &&
        value.readRoots.every(
          (item) =>
            typeof item === 'string' &&
            item.length > 0 &&
            item.length <= ROUTINE_PATH_CHARS &&
            !item.includes('\0'),
        ))) &&
    (value.botId === undefined || value.botId === null || typeof value.botId === 'string') &&
    (value.botName === undefined || value.botName === null || typeof value.botName === 'string') &&
    (value.botHandle === undefined ||
      value.botHandle === null ||
      typeof value.botHandle === 'string') &&
    isAgentId(value.agentId) &&
    (value.model === null || typeof value.model === 'string') &&
    (value.effort === null || typeof value.effort === 'string') &&
    isPermissionScope(value.scope) &&
    (value.permissionMode === undefined ||
      value.permissionMode === null ||
      value.permissionMode === 'ask' ||
      value.permissionMode === 'accept-edits' ||
      value.permissionMode === 'auto' ||
      value.permissionMode === 'full-access') &&
    (value.allowSubsessions === undefined || typeof value.allowSubsessions === 'boolean') &&
    (value.reportPolicy === undefined || isRoutineReportPolicy(value.reportPolicy)) &&
    isTimeLimit(value.timeLimitMinutes) &&
    typeof value.enabled === 'boolean'
  )
}

function isRoutineChangeOutcome(value: unknown): value is RoutineChangeOutcome {
  if (!isRecord(value)) return false
  switch (value.kind) {
    case 'done':
      return typeof value.routineId === 'string'
    case 'declined':
    case 'expired':
    case 'ended':
      return true
    case 'failed':
      return typeof value.message === 'string'
    default:
      return false
  }
}

function isBotChangeOutcome(value: unknown): value is BotChangeOutcome {
  if (!isRecord(value)) return false
  switch (value.kind) {
    case 'done':
      return (
        typeof value.botId === 'string' &&
        (value.botName === undefined || typeof value.botName === 'string')
      )
    case 'declined':
    case 'expired':
    case 'ended':
      return true
    case 'failed':
      return (
        typeof value.message === 'string' &&
        (value.reason === undefined || isBotChangeFailReason(value.reason)) &&
        (value.handle === undefined || typeof value.handle === 'string')
      )
    default:
      return false
  }
}

function isBotReceiptJob(value: unknown): value is BotReceiptJob {
  return (
    isRecord(value) &&
    typeof value.requestId === 'string' &&
    typeof value.title === 'string' &&
    isAgentId(value.agentId) &&
    (value.targetHostId === null || typeof value.targetHostId === 'string') &&
    typeof value.targetHostName === 'string' &&
    typeof value.projectPath === 'string' &&
    typeof value.projectName === 'string' &&
    (value.workspace === undefined || value.workspace === true) &&
    (value.branch === null || typeof value.branch === 'string') &&
    (value.level === undefined || isBotGrantLevel(value.level)) &&
    (value.sessionId === null || typeof value.sessionId === 'string') &&
    typeof value.status === 'string'
  )
}

function isBotHandoffDispatchRef(value: unknown): value is BotHandoffDispatchRef {
  return (
    isRecord(value) &&
    typeof value.requestId === 'string' &&
    typeof value.title === 'string' &&
    typeof value.status === 'string' &&
    (value.sessionId === null || typeof value.sessionId === 'string') &&
    (value.targetHostId === null || typeof value.targetHostId === 'string') &&
    typeof value.projectPath === 'string' &&
    typeof value.projectName === 'string'
  )
}

function isTaskDeliverable(value: unknown): value is TaskDeliverable {
  if (!isRecord(value)) return false
  const detail = value.detail === null || typeof value.detail === 'string'
  switch (value.kind) {
    case 'pull_request':
      return typeof value.url === 'string'
    case 'document':
      return (
        typeof value.artifactId === 'string' &&
        typeof value.version === 'number' &&
        typeof value.title === 'string'
      )
    case 'file':
      return typeof value.title === 'string' && detail && typeof value.path === 'string'
    case 'link':
      return typeof value.title === 'string' && detail && typeof value.url === 'string'
    default:
      return false
  }
}

/**
 * Merges what applies the same as one patch, as the host does before a flush: consecutive text
 * appends to an entry, consecutive session updates, and an entry update into the entry's earlier
 * update when no patch between them touches that entry or removes entries. Patches keep their
 * order and none is changed; a merged one is a new object.
 */
export function coalescePatches(patches: readonly Patch[]): Patch[] {
  const out: Patch[] = []
  // The index in `out` of each entry's latest update that nothing has touched since.
  const open = new Map<string, number>()
  for (const patch of patches) {
    const last = out[out.length - 1]
    switch (patch.op) {
      case 'entry.appendText':
        open.delete(patch.id)
        if (last?.op === 'entry.appendText' && last.id === patch.id) {
          out[out.length - 1] = {
            op: 'entry.appendText',
            id: patch.id,
            text: last.text + patch.text,
          }
        } else {
          out.push(patch)
        }
        break
      case 'entry.appendOutput':
        open.delete(patch.id)
        if (last?.op === 'entry.appendOutput' && last.id === patch.id) {
          const combined = last.text + patch.text
          // 合并后的增量超过两倍窗口时裁剪到末尾 `TOOL_OUTPUT_LIMIT + 1`，
          // 既与逐条应用严格等价，又防止通道拥堵合批时内存无限增长。
          const text =
            combined.length > TOOL_OUTPUT_LIMIT * 2 ? trimToolOutputDelta(combined) : combined
          out[out.length - 1] = { op: 'entry.appendOutput', id: patch.id, text }
        } else {
          out.push(patch)
        }
        break
      case 'entry.update': {
        // A GenUI rollback must clear the failed answer even if a retry follows in this batch.
        if ('status' in patch.changes && patch.changes.status === 'active') {
          open.delete(patch.id)
          out.push(patch)
          break
        }
        const at = open.get(patch.id)
        const earlier = at === undefined ? undefined : out[at]
        if (at !== undefined && earlier?.op === 'entry.update') {
          out[at] = {
            op: 'entry.update',
            id: patch.id,
            changes: { ...earlier.changes, ...patch.changes } as EntryChanges,
          }
        } else {
          open.set(patch.id, out.length)
          out.push(patch)
        }
        break
      }
      case 'session.update':
        if (last?.op === 'session.update') {
          out[out.length - 1] = {
            op: 'session.update',
            changes: { ...last.changes, ...patch.changes },
          }
        } else {
          out.push(patch)
        }
        break
      case 'entry.add':
        open.delete(patch.entry.id)
        out.push(patch)
        break
      case 'thread.reset':
      case 'thread.truncate':
        open.clear()
        out.push(patch)
        break
    }
  }
  return out
}

const ARTIFACT_ACTIONS = new Set<string>(['create', 'update', 'restore', 'delete'])

const LEGACY_BOT_CONTEXT_BLOCK_RE =
  /^\s*<kettu-bot-context>[\s\S]*?<\/kettu-bot-context>(?:(?:[ \t]*\r?\n)+|[ \t]+)?/

/**
 * Strips one or more leading legacy `<kettu-bot-context>...</kettu-bot-context>` system preambles
 * (with optional leading whitespace and trailing blank lines) that earlier builds prepended
 * directly into a Bot main conversation's user message text, without altering body text or inline
 * mentions.
 */
export function stripLegacyBotContext(text: string): string {
  if (!text.includes('<kettu-bot-context>')) return text
  let rest = text
  for (;;) {
    const next = rest.replace(LEGACY_BOT_CONTEXT_BLOCK_RE, '')
    if (next === rest) break
    rest = next
  }
  if (rest !== text && rest.trim() === '') return ''
  return rest
}

/**
 * Returns user content with leading legacy `<kettu-bot-context>` preambles removed from text parts
 * (dropping text parts that held only the preamble), or null when nothing changed.
 */
export function stripLegacyBotContextFromContent(
  content: readonly UserContent[],
): UserContent[] | null {
  let changed = false
  const out: UserContent[] = []
  for (const part of content) {
    if (part.type !== 'text') {
      out.push(part)
      continue
    }
    const stripped = stripLegacyBotContext(part.text)
    if (stripped === part.text) {
      out.push(part)
      continue
    }
    changed = true
    if (stripped !== '') out.push({ ...part, text: stripped })
  }
  return changed ? out : null
}

/**
 * Returns a thread entry with legacy `<kettu-bot-context>` preambles stripped from user text parts,
 * preserving the original object reference when nothing changed.
 */
export function stripLegacyBotContextFromEntry<T extends ThreadEntry>(entry: T): T {
  if (entry.kind !== 'user') return entry
  const content = stripLegacyBotContextFromContent(entry.content)
  return content ? { ...entry, content } : entry
}

const BOT_WORK_REPORT_PREFIX = '[Bot work report \u2014 '
const BOT_WORK_REPORT_HEADER_RE = /^\[Bot work report \u2014 [^\]]+\]$/
const BOT_WORK_REPORT_ATTEMPT_RE = / \[(?:attempt |superseded by )[^\]]+\]$/
const BOT_WORK_REPORT_ITEM_RE =
  /^- \[([^\]]+)\] "(.+)" on (.+?) \((completed|failed(?:\s*\([\s\S]*\))?|cancelled(?:\s*\([\s\S]*\))?)\)$/

/**
 * Parses a legacy Kettu Bot work report prompt (queued or stored with `kettu: true` before
 * structured `from.ended` metadata was attached) into a `FromSession` with `ended` so both the
 * thread and composer queue draw it as a structured report row instead of raw internal text.
 */
export function parseLegacyBotWorkReport(
  content: readonly UserContent[],
  at?: number,
): (FromSession & { ended: FromSessionEnded }) | null {
  const text = content
    .filter((part): part is Extract<UserContent, { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
    .trim()
  if (!text.startsWith(BOT_WORK_REPORT_PREFIX)) return null
  const lines = text.split(/\r?\n/)
  const header = lines[0]?.trim() ?? ''
  if (!BOT_WORK_REPORT_HEADER_RE.test(header)) return null

  const items: Array<{ title: string; stopReason: StopReason | null }> = []
  let inSummary = false
  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (trimmed === '') {
      inSummary = false
      continue
    }
    if (!inSummary && trimmed.startsWith('Treat the session replies above')) break
    if (trimmed.startsWith('Summary:')) {
      inSummary = true
      continue
    }
    const candidate = trimmed.replace(BOT_WORK_REPORT_ATTEMPT_RE, '')
    const match = BOT_WORK_REPORT_ITEM_RE.exec(candidate)
    if (match) {
      inSummary = false
      const title = match[2]!.trim()
      const outcome = match[4]!
      const stopReason: StopReason | null =
        outcome === 'completed' ? 'end_turn' : outcome.startsWith('cancelled') ? 'cancelled' : null
      items.push({ title, stopReason })
      continue
    }
    if (inSummary) continue
  }

  const completedAt = typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : undefined
  const stopReason: StopReason | null =
    items.length === 0
      ? 'end_turn'
      : items.every((item) => item.stopReason === 'end_turn')
        ? 'end_turn'
        : items.every((item) => item.stopReason === 'cancelled')
          ? 'cancelled'
          : null
  const ended: FromSessionEnded = {
    agent: '',
    stopReason,
    ...(completedAt !== undefined ? { completedAt } : {}),
  }
  return {
    sessionId: '',
    title: items
      .map((item) => item.title)
      .filter(Boolean)
      .join(', '),
    ended,
  }
}

/**
 * Resolves structured completion report metadata for a queued prompt or thread user entry, falling
 * back to parsing legacy `kettu: true` Bot work reports that predate `from.ended`.
 */
export function sessionReportFrom(source: {
  from?: FromSession
  kettu?: true
  content: readonly UserContent[]
  at?: number
}): (FromSession & { ended: FromSessionEnded }) | null {
  if (source.from?.ended) {
    return { ...source.from, ended: source.from.ended }
  }
  if (source.kettu) {
    return parseLegacyBotWorkReport(source.content, source.at)
  }
  return null
}

const BOT_WORK_STALL_HEADER =
  '[Bot work stall notice \u2014 sub-session still running with no activity]\n'
const BOT_WORK_STALL_SILENCE_RE =
  /^(?:Emitted a final|Called report_delivery).* no output or tool activity for (\d+) (minute|second)s?\.$/m

/**
 * The Kettu event a queued prompt or thread user entry carries, falling back to reading a Bot work
 * stall notice stored before it carried one. The notice must name its own sender's session, so a
 * message that only quotes one stays a message.
 */
export function kettuEventFrom(source: {
  from?: FromSession
  content: readonly UserContent[]
}): FromKettuEvent | undefined {
  const { from } = source
  if (!from || from.event) return from?.event
  const part = source.content[0]
  if (from.report !== false || from.bot || part?.type !== 'text') return undefined
  const { text } = part
  if (!text.startsWith(BOT_WORK_STALL_HEADER)) return undefined
  if (!text.includes(`(sessionId=${from.sessionId}, running)`)) return undefined
  const silence = BOT_WORK_STALL_SILENCE_RE.exec(text)
  if (!silence) return undefined
  const minutes = silence[2] === 'minute' ? Math.max(1, Number(silence[1])) : 1
  return { kind: 'work_stall', minutes }
}

/**
 * Builds a concise single-line preview summary from prompt content, stripping any legacy Bot
 * context preamble, collapsing whitespace, and capping length without splitting surrogate pairs.
 */
export function summarizePendingInterSessionContent(content: readonly UserContent[]): string {
  const parts: string[] = []
  for (const part of content) {
    if (part.type === 'text') {
      const text = stripLegacyBotContext(part.text).trim()
      if (text) parts.push(text)
    } else if (part.ref.kind === 'link') {
      const link = part.ref.name.trim() || part.ref.uri.trim()
      if (link) parts.push(link)
    } else if (part.ref.kind === 'attachment') {
      const name = part.ref.attachment.name.trim()
      if (name) parts.push(name)
    }
  }
  const collapsed = parts.join(' ').replace(/\s+/g, ' ').trim()
  if (!collapsed) return ''
  const chars = Array.from(collapsed)
  if (chars.length <= PENDING_INTER_SESSION_SUMMARY_CHARS) return collapsed
  return `${chars
    .slice(0, PENDING_INTER_SESSION_SUMMARY_CHARS - 1)
    .join('')
    .trimEnd()}\u2026`
}

/**
 * Projects internal `pendingInterSession` items into read-only `PendingInterSessionTask` entries
 * in FIFO order. Internal completion reports (`ended` / `handoff`) and Kettu system events are
 * excluded so only incoming executable tasks are shown.
 */
export function toPendingInterSessionTasks(
  items: readonly QueuedPrompt[],
  resolveSourceTitle?: (sessionId: string) => string | null,
): PendingInterSessionTask[] {
  const out: PendingInterSessionTask[] = []
  for (const item of items) {
    if (
      item.interSessionKind === 'notification' ||
      item.from?.ended !== undefined ||
      item.from?.handoff !== undefined ||
      item.from?.event !== undefined ||
      sessionReportFrom(item) !== null
    ) {
      continue
    }
    // A plugin's message comes from no session.
    const sourceSessionId = item.from?.plugin
      ? undefined
      : item.from?.sessionId?.trim() || undefined
    const rawLabel =
      item.from?.bot?.name?.trim() ||
      item.from?.title?.trim() ||
      (sourceSessionId ? resolveSourceTitle?.(sourceSessionId)?.trim() : null) ||
      null
    const sourceHostName = item.from?.hostName?.trim() || undefined
    out.push({
      id: item.id,
      order: out.length + 1,
      summary: summarizePendingInterSessionContent(item.content),
      enqueuedAt: item.at,
      sourceLabel: rawLabel,
      ...(sourceSessionId ? { sourceSessionId } : {}),
      ...(sourceHostName ? { sourceHostName } : {}),
    })
  }
  return out
}

/** Structural equality check for two read-only pending inter-session task lists. */
export function samePendingInterSessionTasks(
  a: readonly PendingInterSessionTask[] | undefined,
  b: readonly PendingInterSessionTask[] | undefined,
): boolean {
  const left = a ?? []
  const right = b ?? []
  if (left.length !== right.length) return false
  for (let i = 0; i < left.length; i++) {
    const x = left[i]!
    const y = right[i]!
    if (
      x.id !== y.id ||
      x.order !== y.order ||
      x.summary !== y.summary ||
      x.enqueuedAt !== y.enqueuedAt ||
      x.sourceLabel !== y.sourceLabel ||
      x.sourceSessionId !== y.sourceSessionId ||
      x.sourceHostName !== y.sourceHostName
    ) {
      return false
    }
  }
  return true
}
