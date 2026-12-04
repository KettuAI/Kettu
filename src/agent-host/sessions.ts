// Live sessions: the authoritative thread state, prompts, permissions, cancellation, the
// session lifecycle, sub-sessions, and the session index.

import type { DeviceAccessAnswer, DeviceAccessDecision } from '@shared/device-agent'
import type {
  GenUiAnswer,
  GenUiCreateRequest,
  GenUiCreateResult,
  GenUiUpdateRequest,
  GenUiUpdateResult,
} from './genui/tools'
import type { PublishVisibility } from '@shared/market-publish'
import type { NotificationSoundScenario } from '@shared/notification-sounds'
import type { RemoteSessionInspect, RemoteStarterRef } from '@shared/host-dispatch'
import type { PermissionRelay } from '@shared/plugin-channels'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ALREADY_ANSWERED,
  REMOVED_WHILE_STARTING,
  type AgentStatus,
  type AttachmentBytes,
  type ContextBreakdown,
  type DelegateAgentsResult,
  type DelegateTargetAgent,
  type DelegateUnavailableReason,
  type ImportableSession,
  type ConversationHit,
  type LastTurn,
  type LastTurnLimit,
  type OutlineEntry,
  type OutlineTitle,
  type PlanLimit,
  type PlanProgress,
  type RemoteDelegationRecordParams,
  type ReturnedMessage,
  type RunningWork,
  type SessionAttention,
  type SessionBranchesResult,
  type SessionOutputs,
  type SessionPullRequest,
  type SearchIndexing,
  type SessionFindMatch,
  type SessionListDelta,
  type SessionSummary,
  type SessionUsageItem,
  type SideChatAgent,
  type LightAgent,
  type StartNotice,
  type StillRunning,
} from '@shared/agent-host'
import { isFullAccessMode, type HarnessId } from '@shared/agents'
import {
  captureTaskPermissionFromConfig,
  effectiveModeOf,
  KETTU_ALLOW_SESSION_OPTION_ID,
  modeOptionIdFor,
  resolveInheritedParentMode,
  resolveSessionAlwaysAllowAction,
  resolveWorkflowStepPermission,
  workflowPermissionRank,
  type SessionAlwaysAllowAction,
  type TaskPermissionPolicy,
  type WorkflowPermissionMode,
} from '@shared/permission-modes'
import { resolveHarnessCapabilities } from '@shared/harness-capabilities'
import { LOCALES } from '@shared/locale'
import { PROMPT_BYTES, promptShare } from '@shared/attachments'
import { CONTEXT_REFRESH_MS, type ContextEstimates } from '@shared/context'
import {
  canEditAt,
  hasAgentOutput,
  promptLine,
  promptOccurrence,
  turnsFrom,
  usedAtEnd,
} from '@shared/rewind'
import { firstLine, OUTLINE_TEXT, outlineText } from '@shared/outline'
import { limitLevel, limitsForModel, modelOptionForValue } from '@shared/plan-limits'
import { reachedLimit } from '@shared/session-groups'
import { longEnough, queryWords } from '@shared/search-fold'
import { mentionedSkills } from '@shared/slash'
import { originLabel, type BrowserOriginAnswer, type BrowserOriginDecision } from '@shared/browser'
import type {
  ControlOutcome,
  ControlStep,
  ControlSurface,
  SurfaceAccessAnswer,
  SurfaceAccessDecision,
} from '@shared/control'
import type {
  ComputerApp,
  ComputerAppAnswer,
  ComputerAppDecision,
  ComputerSetupOutcome,
  ComputerSetupStep,
} from '@shared/computer-use'
import {
  normalizeUpdateResumeSessions,
  type UpdateResumeFile,
  type UpdateResumeSession,
} from '@shared/update-resume'
import type {
  AttentionRequest,
  BackgroundWork,
  BusyCounts,
  BusySession,
} from '@shared/host-control'
import type { Platform } from '@shared/platform'
import { isPluginStarter, pluginStarter, type PluginHookEvent } from '@shared/plugins'
import type { PluginMentionRef } from '@shared/plugin-refs'
import type { PortDevice } from '@shared/remote/device'
import {
  botSessionTitle,
  isWorkingSessionStatus,
  normalizeBotProjectPath,
  type Bot,
  type BotChangeAction,
  type BotGrantLevel,
  type BotHostProjectMode,
  type BotSessionRef,
  type BotTargetAccessDecision,
  type BotTargetAccessOutcome,
  type BotWorkPermissionAnswer,
} from '@shared/bots'
import {
  BOT_WORKSPACE_LEVEL,
  botTurnLevel,
  botWorktreeForLevel,
  grantLevelOfScope,
  isOwnerBotSource,
  minGrantLevel,
  scopeLevelOf,
  scopeOfLevel,
} from '@shared/bot-grants'
import type { PermissionScope } from '@shared/routines'
import { DEFAULT_SETTINGS, type HostSettings } from '@shared/settings'
import {
  MEMORY_PROPOSALS_WAITING,
  type MemoryAction,
  type MemoryDecision,
  type MemoryDraft,
  type MemoryEntry,
  type MemoryScope,
  type MemorySource,
} from '@shared/memory'
import type {
  SshAccessAnswer,
  SshAccessAskDraft,
  SshAlertDraft,
  SshExecAnswer,
  SshExecAskDraft,
  SshRolloutAnswer,
} from './ssh/tools'
import type { SshSessionMode } from './ssh/policy'
import { SSH_APPROVAL_WAIT_MS, type SshLeaseDurationMinutes } from '@shared/ssh-vault'
import {
  buildGenUiFallbackMarkdown,
  formatGenUiActionNotice,
  GENUI_FORMAT,
  type GenUiState,
  type GenUiSubmission,
} from '@shared/genui'
import {
  applyPatchInPlace,
  backgroundTaskOutputReadable,
  backgroundTaskStopCapability,
  coalescePatches,
  entryMessageId,
  failedAfterTurnEnd,
  harnessOf,
  hasTrailingRetryableNotice,
  retryableTurn,
  trailingRetryableNotice,
  stripLegacyBotContext,
  stripLegacyBotContextFromEntry,
  stripToolOutputMeta,
  threadEntries,
  threadFromSnapshot,
  UnknownEntryError,
  type AgentId,
  type BackgroundTaskView,
  type ConfigOption,
  type FormValues,
  type FromDevice,
  type FromSession,
  type MemoryWriteEntry,
  type OlderPage,
  type Patch,
  type PatchBatch,
  type PluginAttached,
  type PendingElicitation,
  type PendingQuestion,
  type PermissionOption,
  type PlanEntry,
  type PromptCache,
  type ProblemReportEntry,
  type ProblemReportOutcome,
  type PlanItem,
  type QuestionAnswer,
  type SessionInterrupted,
  type SessionInterruptedReason,
  type SessionSnapshot,
  type QueuedComments,
  type SessionStatus,
  type SessionView,
  type StopReason,
  type Attachment,
  type CommandRun,
  type ContentRef,
  type SlashCommand,
  type BrowserOriginEntry,
  type ControlAskEntry,
  type ControlNoteEntry,
  type DeviceAccessEntry,
  type SurfaceAccessEntry,
  type MarketPublishEntry,
  type MarketPublishOutcome,
  type SettingChangeItem,
  type SettingsChangeEntry,
  type TaskDeliveryEntry,
  type RemoteDelegationEntry,
  type SettingsChangeOutcome,
  type RoutineAction,
  type RoutineChangeEntry,
  type RoutineChangeOutcome,
  type McpChangeEntry,
  type McpChangeOutcome,
  type BotChangeEntry,
  type BotChangeOutcome,
  type BotTargetAccessEntry,
  type BotDispatchEntry,
  type BotHandoffDispatchRef,
  type BotHandoffEntry,
  type BotWorkRequestEntry,
  type GenUiEntry,
  type ComputerAppEntry,
  type ComputerSetupEntry,
  type ComputerUseView,
  type DeclaredHook,
  type DeclaredItem,
  type ProjectMcpDecision,
  type ProjectMcpEntry,
  type QueuedPrompt,
  type SideChatEntry,
  type SideChatRoute,
  type SideChatSaw,
  type SideChatView,
  type ThreadEntry,
  type ThreadState,
  type TokenTotals,
  type ToolEntry,
  type UserContent,
} from '@shared/thread'
import {
  attachSessionToPlanItems,
  latestPlanInThread,
  latestPlanWithLinks,
  mergePlanStepSessions,
} from '@shared/plan-subagents'
import {
  agentEntryBefore,
  gitPatch,
  ReplayKeeper,
  startedPatch,
  writePatch,
  type ArtifactWrite,
} from './artifacts/entries'
import {
  allowOnceOption,
  changedFiles,
  extractExitCode,
  liveQuickOptions,
  permissionDiffCounts,
  replySummary,
  requestText,
} from './attention'
import { riskyRequest } from './command-safety'
import type { MarketAnswer, MarketAsk } from './marketplace/publish-tools'
import type { SettingsAnswer, SettingsAsk } from './settings/tools'
import type { RoutineAnswer, RoutineAsk } from './routines/tools'
import type { McpAnswer, McpAsk } from './marketplace/mcp-tools'
import type { BotAnswer, BotAsk, BotTargetAccessAnswer, BotTargetAccessAsk } from './bots/tools'
import { MODE_OPTION as AGY_MODE_OPTION } from './acp/agy-plan'
import { parseContextReport } from './acp/claude-reports'
import {
  isValueOf,
  resolveStartOption,
  startModeIn,
  startOrder,
  withFreshModels,
  type AgentOptionsStore,
  type ReplacedValue,
} from './agent-options'
import {
  blockBytes,
  embedFile,
  linkBlock,
  pastedTextBlock,
  resolvePath,
  sendAttachment,
  toArrayBuffer,
  type Attachments,
} from './attachments'
import type { ExitInfo } from './agent-process'
import { agentError, type AgentManager, type AgentRuntime } from './agents'
import { mergePreservedConfig, restoreOrder } from './acp/agy-access'
import {
  allowsBypassPermissions as allowsClaudeBypass,
  DEFAULT_EFFORT as CLAUDE_DEFAULT_EFFORT,
  DEFAULT_MODEL as CLAUDE_DEFAULT_MODEL,
  OPTION_IDS as CLAUDE_OPTION_IDS,
} from './claude/config'
import { MODE_ID as CODEX_MODE_ID, peerSpeedOptionId } from './codex/config'
import { CONFIG as DSH_CONFIG } from './dsh/options'
import {
  carryMode,
  isInactiveWhenMissing,
  lostValues,
  lostValuesNotice,
  type LostValue,
} from './config-notice'
import {
  AgentRequestError,
  promptBlocks,
  RewindPointMissingError,
  skillNotice,
  SideQuestionUnsupported,
  type AgentConnection,
  type ForkPoint,
  type RewindPoint,
  type RewoundSession,
  type McpServer,
  type ModelTokens,
  type PermissionAnswer,
  type PermissionRequest,
  type ProjectHooksGate,
  type PromptBlock,
  type ListedSession,
  type OpenedSession,
  type SessionMemory,
  type SessionOptions,
  type SessionTarget,
  type SideAnswer,
  type SideAnswerEvents,
  type SideQuestion,
} from './connection'
import type { Diagnostics } from './diagnostics'
import { isDiskFullError } from './disk-full'
import { formatExitReason, type AgentExitDetail } from './exit-reason'
import { answeredFields, checkedValues } from './elicitation'
import { holdsNothing, mayBeEmpty } from './empty-sessions'
import type { McpTransports } from './marketplace/servers'
import type { SessionSkill } from './marketplace/skill-tools'
import { questionsResult } from './question-answers'
import { HostError, invalidParams, notFound } from './errors'
import { listOf, t, type HostKey } from './i18n'
import type { CommandNeeds } from './commands/format'
import type { CommandExpansion } from './commands/service'
import { roleBlock } from './roles/format'
import type { FoundRole } from './roles/service'
import { logText } from './localized-error'
import {
  GITHUB_PULL_REQUEST_URL,
  githubReferenceOf,
  type SessionWorktree,
  type WorktreeFailure,
  type WorktreeKeptRepository,
} from '@shared/git'
import type { TurnUndoFileDigest, TurnUndoPreview, TurnUndoResult } from '@shared/turn-undo'
import { applyTurnUndo, previewTurnUndo } from './turn-undo'
import type { GitEventDraft, GitServiceApi } from './git/api'
import { canonicalizePath, isInside, pathKey, samePath } from './paths'
import type { ProjectHooksAnswers } from './project-hooks'
import type { AnsweredServer, ProjectMcpAnswers } from './project-mcp'
import {
  folderHandOff,
  type FolderDeclared,
  type FolderNotice,
  type FolderServer,
  type FolderSettings,
} from './project-settings'
import { HELPER_SETTINGS } from './claude/project-hooks'
import { REPORTS_PER_DAY, type ReportDraft } from './report-tool'
import {
  isCompactCommand,
  isContextOverflowError,
  isContextWindowFull,
  supportsCompactCommand,
} from './context-overflow'
import { isOutOfCredit } from './out-of-credit'
import { planRevision } from './plan-revision'
import { watchSettings, type PreparedRecords, type WatchTarget } from './prepared'
import type { Projects } from './projects'
import type { LastRequest, OutsideReader } from './outside-sessions'
import type { CacheTtlReader } from './prompt-cache'
import type { ModelRequestsReader, RequestsTarget } from './model-requests/reader'
import type {
  LastRequest as SessionLastRequest,
  ModelRequestRaw,
  ModelRequestsOverview,
  ModelRequestsPage,
} from '@shared/model-requests'
import type { OutputSpeed } from '@shared/output-speed'
import { missedCache, type IdleRelease } from './idle-release'
import { isSleepToolEntry } from './interruptible-wait'
import {
  combineReportTexts,
  reportText,
  toolAgentStatus,
  type StoppedSessionRef,
  type ToolChoices,
  type ToolDelivery,
  type ToolMode,
  type ToolSession,
  type ToolStopResult,
} from './session-tools'
import {
  defaultMode,
  FULL_ACCESS_RANK,
  inheritedMode,
  isRanked,
  modeLabel,
  modeRank,
  normalizeModeAlias,
  resolveStartedScope,
  startableModes,
  startedCeiling,
  startedMode,
  starterRank,
  STARTED_MAX,
  type ModeRank,
  type StartedScope,
} from './started-mode'
import type { RoutineSessionHooksRef, RoutineSessionStart } from './routines/hooks'
import type {
  StepLimit,
  StepSendDelivery,
  StepSendOptions,
  TaskSessionHooksRef,
  TaskStepStart,
} from './workflow/engine'
import { workflowOptionsFromConfig } from './workflow/host-agents'
import {
  attachmentText,
  denialAnswer,
  requestFacts,
  type PluginAttachment,
  type PluginDenial,
  type RequestFacts,
} from './plugin-runtime/hooks'
import { askingModeForScope, scopeAnswer, withinScope } from './routines/scope'
import { CONTEXT_REPORT, runReport } from './reports'
import type { ScratchFolders } from './scratch'
import type { WorktreeInspection } from './worktrees/api'
import type { PrepareState, SetupLog, WorktreeManager } from './worktrees/manager'
import { BranchNaming } from './worktrees/naming'
import {
  carriedContext,
  compactedTurns,
  latestTurnReply,
  sideContext,
  threadTurns,
  type CarriedContext,
  type RenderedTurn,
} from './carried-context'
import {
  MAX_DISMISSED_REFERENCES,
  MAX_SESSION_PULL_REQUESTS,
  type EarlierAgent,
  type JsonFile,
  type OutsideValues,
  type PendingCarry,
  type ReturnedFile,
  type RunningSessionSnapshot,
  type RunningSessionsFile,
  type SessionRecord,
  type SessionRole,
  type SessionsFile,
  type WorktreeRecord,
} from './storage'
import { SUMMARY_RETRY_MS, writeTitles } from './outline-titles'
import { lightTarget, type LightTarget } from './light-model'
import {
  SIDE_ANSWER_CHARS,
  SIDE_STEPS,
  SIDE_TEXT_MS,
  answerFork,
  answerHidden,
  answersForOthers,
  copySaw,
  forkPrompt,
  hiddenPrompt,
  ownSaw,
  questionText,
  sideHistory,
  sideRoute,
  sideRouteWith,
} from './side-chat'
import {
  agySuggestMode,
  echoesInternalPrompt,
  planModeOn,
  SUGGEST_QUESTION,
  SUGGEST_TIMEOUT_MS,
  suggestionRoute,
  suggestionText,
  type AgySuggestMode,
  type SuggestionRoute,
} from './next-message'
import { stripSuggestionMarker, type MarkerSuggestStatus } from './next-message-marker'
import { usesBuiltInPlan } from './plan-tool'
import type { ServiceSuggestMode } from './artifacts/service'
import { SIDE_ENTRIES, type StoredSideChat } from './threads/side-chat'
import {
  resolveSessionWorkspace,
  sessionWorkspace,
  workspacePromptBlock,
  type SessionWorkspace,
} from './session-workspace'
import { ToolActivity } from './session-activity'
import {
  expectsNonLatinScript,
  listedTitle,
  localizeSessionTitle,
  regenerateSessionTitle,
  sanitizeSessionTitleConstraints,
  shouldLocalizeUpstreamTitle,
  titleConversationContext,
  titleMessageText,
  writeBranchSlug,
  writeSessionTitle,
} from './session-titles'
import {
  addTokenTotals,
  firstUserMessage,
  isStopReason,
  mergeConfig,
  newTurnScope,
  SYNTHETIC_MODE_ID,
  titleWithoutAhead,
  type MapperEffect,
  type MapperOutput,
  type RequestCache,
  type SubagentState,
  type TurnScope,
} from './session-updates'
import {
  changesStored,
  imageBlobs,
  opensTurn,
  pageStart,
  settled,
  splitLinks,
  storedBlobs,
  storedSession,
  withImageBytes,
  type ImageMode,
  type OutlineRow,
  type PositionedEntry,
  type StoredBlob,
  type StoredEntry,
  type StoredOutline,
  type StoredThread,
  type ThreadPage,
  type ThreadWrite,
} from './threads/model'
import {
  CACHE_NOTICE_MIN_TOKENS,
  cacheExpiry,
  cacheHitOf,
  cacheSampleOf,
  detectCacheDrop,
  knownExpiry,
  type CacheSample,
} from '@shared/prompt-cache'
import { turnPhase } from '@shared/turn-phase'
import { isSubscriptionAccount, type TurnUsage } from '@shared/turn-usage'
import { originOf, originText, restoredOrigins, type StoredOrigin } from './threads/origins'
import { ThreadStoreError, type ThreadStore } from './threads/store'
import { normalizeModel, priceFor, type UsageRow } from './usage/model'
import { buildTurnUsage, recordRows } from './usage/record'

/** Harnesses whose every tool call Kettu answers inside a Bot's level; others ask the user. */
const BOT_GATED_HARNESSES: ReadonlySet<string> = new Set(['claude-code', 'codex'])

/** Harnesses that keep one full CLI process per live session and share the idle process budget. */
const PER_SESSION_IDLE_HARNESSES: ReadonlySet<string> = new Set([
  'claude-code',
  'antigravity',
  'codebuddy',
])

/** What a step may do without asking until it reports: edit and run commands in its folder. */
const STEP_SCOPE: PermissionScope = { level: 'commands', web: false }

export interface SessionTimings {
  /** Patches of a session are flushed at most this often. */
  flushMs: number
  /** How long the host waits for an agent to confirm `session/cancel` before ending the turn. */
  cancelFallbackMs: number
  /** A changed thread is stored at most this long after its change; a turn's end stores it at once. */
  checkpointMs: number
  /** An idle session lets its agent go this long after it left the front... */
  releaseHiddenMs: number
  /** ...or after this long idle in front... */
  releaseShownMs: number
  /** ...or this long after it was only opened to read, nothing sent, wherever it is. */
  releaseUnusedMs: number
  /** 单个 agy 进程周期内累计完成的子代理达到该阈值后，空闲时可提前触发热回收清堆。 */
  agyRecycleSubagents: number
  /** 达到 agy 子代理热回收阈值且会话完全空闲后，自动释放旧 agy 进程的等待时长。 */
  releaseAgySubagentMs: number
  /** 已结束且不在前台显示的 agy 子代理落盘后，从宿主活跃内存卸载的延迟时长。 */
  unloadSubagentMs: number
  /** How long after a request the agent's transcript is read for its cache's lifetime. */
  cacheReadMs: number
  /** A prepared session is replaced this long after the last change to the agent's settings. */
  settingsDelayMs: number
  /** An agent that lists its titles is read once more this long after the first turn's end. */
  listedTitleRetryMs: number
  /** The free direct context reader's polling interval and activity coalescing window. */
  contextRefreshMs: number
  contextDebounceMs: number
  /** Minimum gap between repeated host-level disk-full attention notifications. */
  diskFullCooldownMs: number
  /** Heartbeat interval for refreshing the persisted running-sessions snapshot while turns are active. */
  runningHeartbeatMs: number
}

/** The longest a thread's write waits after writes that failed. */
const MAX_RETRY_MS = 5 * 60_000

/**
 * Sentinel `PendingCarry.entryId` used when a same-agent session lost its backing transcript and
 * was renewed automatically; carries all entries before the next prompt without a takeover card.
 */
const RECOVERED_CARRY_ID = '__recovered__'

const isTakeoverCarry = (carry: PendingCarry | undefined): carry is PendingCarry =>
  carry !== undefined && carry.entryId !== RECOVERED_CARRY_ID

/** 会话列表增量同步保留的最大删除墓碑数；客户端落后超出该窗口时自动回退全量同步。 */
export const SESSION_LIST_TOMBSTONE_LIMIT = 500

export const SESSION_TIMINGS: SessionTimings = {
  flushMs: 16,
  cancelFallbackMs: 10_000,
  checkpointMs: 5_000,
  releaseHiddenMs: 60_000,
  releaseShownMs: 30 * 60_000,
  releaseUnusedMs: 60_000,
  agyRecycleSubagents: 8,
  releaseAgySubagentMs: 2 * 60_000,
  unloadSubagentMs: 5_000,
  cacheReadMs: 1_000,
  settingsDelayMs: 500,
  listedTitleRetryMs: 10_000,
  contextRefreshMs: CONTEXT_REFRESH_MS,
  contextDebounceMs: 500,
  diskFullCooldownMs: 60_000,
  runningHeartbeatMs: 30_000,
}

export interface SessionEvents {
  /**
   * 向订阅端口广播合并后的补丁批次；当批次包含 `entry.appendOutput` 时，附带 `legacy` 工厂，
   * 供未协商 `tool-output-append` 的旧设备按需降级为等价的 `entry.update` 批次。
   */
  patches(batch: PatchBatch, portIds: readonly string[], legacy?: () => PatchBatch): void
  /** To every port, or to `portIds` alone for a prepared session. */
  summary(summary: SessionSummary, portIds?: readonly string[], rev?: number): void
  removed(sessionId: string, portIds?: readonly string[], rev?: number): void
  /** Sessions archived or deleted: what belongs to them outside this host, their terminals, ends. */
  ended(sessionIds: string[]): void
  /**
   * A message waits in the host for a window to take back; null for New session. To every port,
   * or to `portIds` alone, the one that sent it.
   */
  returned(sessionId: string | null, portIds?: readonly string[]): void
  /** Who shows the session in front changed, or a port began to watch it: `showing` are their ports. */
  viewers(sessionId: string, showing: readonly string[], to: readonly string[]): void
  /**
   * `request`: what waits, for a permission, with the answers a notification may give itself.
   * `facts`: what that request asks for, which a plugin that may answer it is told.
   */
  attention(
    sessionId: string,
    kind: 'permission' | 'turn-ended' | 'error',
    title: string,
    body: string,
    request?: AttentionRequest,
    facts?: RequestFacts,
    meta?: { changedFiles?: number; soundScenario?: NotificationSoundScenario },
  ): void
  /** A native subagent finished a running turn (sound-only cue; emits no OS banner). */
  subagentEnded?(sessionId: string): void
  badge(count: number): void
  /** What waits for the user now, by session, each change of it. */
  waiting(sessions: Record<string, string[]>): void
  /** The session was shown or marked read, so its turn was seen. */
  seen(sessionId: string): void
  busy(counts: BusyCounts): void
  /** A turn of a session the user started themselves ended normally. */
  completed(sessionId: string): void
}

/** The artifacts service and the Marketplace's servers, as the sessions pass them to their agents. */
export interface SessionMcp {
  /**
   * What an attach of the session through `connection` passes in `mcpServers`; `suggests` selects
   * tool, marker, or disabled next-message suggestions, and `plan` controls whether Kettu's
   * `set_plan` tool and prompt are exposed.
   */
  servers(
    sessionId: string,
    record: SessionRecord,
    connection: AgentConnection,
    suggests: ServiceSuggestMode,
    plan?: boolean,
  ): McpServer[]
  /**
   * The Marketplace's servers an attach of the agent's session passes beside those, over the
   * transports it speaks, renamed where `taken` already has a name.
   */
  library(
    sessionId: string,
    record: SessionRecord,
    connection: AgentConnection,
    transports: McpTransports,
    taken: readonly string[],
    /** The servers of the session's folder the user let start, which Kettu runs as well. */
    project?: readonly FolderServer[],
  ): McpServer[] | Promise<McpServer[]>
  /**
   * What the library hands the record's agent now, each server by name with a digest of how it
   * runs, to tell what changed since a session attached.
   */
  libraryPrint?(record: SessionRecord): Record<string, string>
  /** The session left memory, closed, released or deleted: its token ends. */
  detached(sessionId: string): void
  turnEnded(sessionId: string): void
  /**
   * The paragraph on where Kettu's tools are and when to use them, for an agent that takes it
   * ahead of its prompt rather than in instructions of its own; `suggests` selects tool, marker,
   * or disabled next-message suggestions, and `plan` controls whether `PLAN_PROMPT` is included.
   */
  guide(agentId: AgentId, suggests: ServiceSuggestMode, plan?: boolean): string
}

/** Kettu's own slash commands, as sessions use them. */
export interface SessionCommands {
  /**
   * The message a text starting with one of the commands expands to; null when it starts with
   * none, or with a name the agent has itself. Throws when the command cannot go.
   */
  expand(text: string, agentOwn: ReadonlySet<string>): Promise<CommandExpansion | null>
  /** What of `needs` the agent is not handed anyway, which its session must be given. */
  extra(agentId: AgentId, needs: CommandNeeds): CommandNeeds
}

/** Kettu's own events as plugins hear of them, and the two hooks that may act. */
export interface SessionPlugins {
  /** Whether a plugin would be sent the event, so nothing is worked out when none would. */
  wants(event: PluginHookEvent): boolean
  /** Tells the plugins that hold the event's permission; nothing waits for them. */
  emit(
    event: PluginHookEvent,
    session: SessionSummary,
    payload?: Record<string, unknown>,
    content?: Record<string, unknown>,
  ): void
  /** What plugins attach to a message about to be sent, within a deadline Kettu never exceeds. */
  attachments(session: SessionSummary, text: string): Promise<PluginAttachment[]>
  /** What the items the user mentioned add to the message, or why one could not be added. */
  mentions(
    session: SessionSummary,
    mentioned: readonly PluginMentionRef[],
  ): Promise<PluginAttachment[]>
  /** The plugin that denies a permission request, when one does within the deadline. */
  check(session: SessionSummary, facts: RequestFacts): Promise<PluginDenial | null>
}

/** Kettu's own roles, as sessions start as them. */
export interface SessionRoles {
  /**
   * The role a reference names. Throws when none does, or when a skill or MCP server it names is
   * not installed or is turned off.
   */
  resolve(ref: string): Promise<FoundRole>
}

/** Kettu's memory as sessions hand it to their agents and write what their agents propose. */
export interface SessionMemoryDeps {
  readonly enabled: boolean
  index(project: string | null, tools: boolean): Promise<string>
  /** The Bot's own memory index, which its work sessions get ahead of the project's and global. */
  botIndex?(botId: string): Promise<string>
  save(
    scope: MemoryScope,
    id: string | null,
    draft: MemoryDraft,
    by: MemorySource,
  ): Promise<{ entry: MemoryEntry; undo: string }>
  remove(scope: MemoryScope, id: string, by: MemorySource): Promise<{ undo: string; title: string }>
  undo(undoId: string): Promise<'undone' | 'changed' | 'gone'>
}

/** A project or bot memory write an agent made, as its thread records it. */
export interface MemoryWritten {
  layer: 'project' | 'bot'
  action: MemoryAction
  memoryId: string
  title: string
  undo: string
}

/** A global or external bot memory write an agent proposed, waiting in its thread for the user. */
export interface MemoryProposal {
  layer?: 'global' | 'bot'
  action: MemoryAction
  memoryId: string | null
  title: string
  draft: MemoryDraft | null
}

export type BotWorkPermissionReason =
  'question' | 'plan' | 'elicitation' | 'risky' | 'outside_scope' | 'above_grant' | 'other'

export interface BotWorkPermissionSnapshot {
  workSessionId: string
  botId: string
  requestId: string
  toolEntryId: string
  toolTitle: string
  toolKind: ToolEntry['toolKind']
  agentId: AgentId
  hostId: string | null
  hostName: string | null
  projectPath: string
  locations: ToolEntry['locations']
  rawInput?: string
  permission: NonNullable<ToolEntry['permission']>
  reason: BotWorkPermissionReason
  /** True when the request requires explicit user approval and the Bot must not self-approve it. */
  requiresUser: boolean
}

export interface SessionManagerDeps {
  platform: Platform
  /** Server-authoritative identity of this host, used for sub-session permission scope checks. */
  hostId?: string
  agents: AgentManager
  projects: Projects
  scratch: ScratchFolders
  /** Makes and prepares sessions' worktrees; without it no session gets one. */
  worktrees?: WorktreeManager
  file: JsonFile<SessionsFile>
  /** Live snapshot of actively running user sessions for restart/crash interruption detection. */
  runningSessions?: JsonFile<RunningSessionsFile>
  /** Messages no session took, kept until a window takes them back. */
  returned: JsonFile<ReturnedFile>
  /** Hands a streamed artifact write's arguments to the artifacts' viewers. */
  artifactWrite?: (
    sessionId: string,
    write: Extract<MapperEffect, { kind: 'artifactWrite' }>,
  ) => void
  /** The user's answers about each folder's own MCP servers; without them none start. */
  projectMcp?: ProjectMcpAnswers
  /**
   * The user's answers about each folder's own settings, Claude Code's hooks among them; without
   * them none apply.
   */
  projectHooks?: ProjectHooksAnswers
  /** Reads what a folder declares for an agent; without it Kettu runs none of its servers. */
  folderDeclared?(cwd: string, agentId: AgentId): Promise<FolderDeclared>
  /** Whether a port is still open, so a failed start knows whether its window can take its message. */
  portOpen(portId: string): boolean
  /** The paired device an open port serves, null for a window's; without it every port is one. */
  portDevice?(portId: string): PortDevice | null
  /** Where threads are stored; without it every session opens through its agent. */
  threads: ThreadStore | null
  /** Active Kettu account id for filtering account-owned artifacts out of session outputs. */
  artifactAccount?(): string | null
  /**
   * The text of a file a session's agent keeps for it, read only from that session's own folder;
   * null when it cannot be read. Without it no such file is read.
   */
  agentFile?(sessionId: string, path: string): Promise<string | null>
  /**
   * The text of a file in the folder a session works in, read as the Files pane reads one; null
   * when it cannot be read there. Without it no such file is read.
   */
  projectFile?(sessionId: string, path: string): Promise<string | null>
  /** The empty folder the hidden sessions for the outline's titles run in. */
  reportsDir: string
  diagnostics: Diagnostics
  git(): GitServiceApi | null
  events: SessionEvents
  /** Each agent's options for New session, kept from its new sessions and the user's choices. */
  options?: AgentOptionsStore
  /** Where each turn's usage is recorded; without it nothing is. */
  usage?: {
    record(rows: UsageRow[]): void
    /** Reads what is new in these agents' logs, when Usage on this computer is on. */
    syncAgents(agentIds: AgentId[]): Promise<void>
    /** Reads Kettu-recorded per-turn usage breakdowns for legacy threads lacking `turn_end.usage`. */
    sessionTurnUsage?(sessionId: string): Promise<Record<string, TurnUsage>>
  }
  /** Reads how long a session's prompt cache lasts from the agent's own transcript. */
  cacheTtl?: CacheTtlReader
  /** Reads a session's requests to its model from the agent's own record of the session. */
  modelRequests?: ModelRequestsReader
  /**
   * Reads how a Claude Code session last ran outside Kettu and whether a process there still has
   * it open; without it a session is imported and attached unchecked.
   */
  outside?: OutsideReader
  /** 删除墓碑保留上限（默认 `SESSION_LIST_TOMBSTONE_LIMIT`），便于测试覆盖窗口溢出回退。 */
  listTombstoneLimit?: number
  /** When idle Claude Code sessions let their agent go; without it they follow `timings`. */
  idleRelease?: IdleRelease
  /** The attachments drafts and queued prompts hold; without it a prompt carries none. */
  attachments?: Attachments
  /** The artifacts service; without it every attach passes no MCP servers. */
  mcp?: SessionMcp
  /**
   * The skills an attach of the session passes, Kettu's own with them when `kettu`, the session
   * reaching Kettu's server, and a workflow step's own; without it none.
   */
  skills?: (
    record: SessionRecord,
    kettu: boolean,
  ) => Promise<Pick<SessionOptions, 'skillRoots' | 'localPlugins'>>
  /**
   * Skills delivered through Kettu's `read_skill` MCP tool for agents that do not load skill
   * folders themselves; null for folder-based agents.
   */
  toolSkills?: (record: SessionRecord) => readonly SessionSkill[] | null
  /** Kettu's own slash commands; without it a text goes as typed. */
  commands?: SessionCommands
  /** Kettu's own roles; without it no session starts as one. */
  roles?: SessionRoles
  /** Plugins' hooks on Kettu's own events; without it none are told. */
  plugins?: SessionPlugins
  /** Kettu's memory; without it no session is handed any. */
  memory?: SessionMemoryDeps
  /** The prepared sessions not yet adopted or removed, kept for the host after a crash. */
  prepared?: PreparedRecords
  /** What to watch for changes to the agent's options in a folder; without it nothing is. */
  settingsTargets?: (agentId: AgentId, folder: string) => WatchTarget[]
  /** The host's settings, read as a turn starts for whether a title is to be written. */
  settings: () => HostSettings
  /** What a routine's run hears of its session; set once the routines manager exists. */
  routine?: RoutineSessionHooksRef
  /** Returns the workspace-scoped permission boundary restored for one of a Bot's chats. */
  botMainScope?(botId: string, agentId: AgentId, sessionId: string): PermissionScope | null
  /** Folders a Bot session may read outside its own: the Bot's local grants and one-time grants. */
  botReadRoots?(botId: string, sessionId: string): string[]
  /** Brings an archived chat back as one of its Bot's chats; false when no Bot keeps it. */
  restoreBotChat?(sessionId: string): Promise<boolean>
  /** Returns the hidden `<kettu-bot-context>` system block for one of a Bot's chats. */
  botMainContext?(botId: string, sessionId: string): Promise<string | null>
  /** Whether `sessionId` is a Bot main session with active in-flight dispatched work. */
  botMainHasActiveWork?(sessionId: string): boolean
  /** Resolves Bot `FromSession` metadata for attributing prompts inside its work sessions. */
  botWorkFrom?(botId: string): FromSession | null
  /** Called when a local `bot_work` session pauses on a permission, question, plan, or elicitation. */
  botWorkPermissionRequested?(snapshot: BotWorkPermissionSnapshot): void
  /** Called when a local `bot_work` session's pending permission request settles. */
  botWorkPermissionSettled?(
    workSessionId: string,
    requestId: string,
    result: NonNullable<ToolEntry['permissionResult']>,
  ): void
  /** Forwards a user's answer from an escalated `bot_work_request` card in Bot main chat back to its work session. */
  botWorkRequestAnswered?(
    mainSessionId: string,
    requestId: string,
    answer: BotWorkPermissionAnswer,
    device?: FromDevice,
  ): Promise<NonNullable<ToolEntry['permissionResult']>>
  /** Extra client ports showing a session via another surface (such as `bots.show`). */
  showingPorts?(sessionId: string): readonly string[]
  /** Notifies the host whenever a real user submits a prompt to a session (not `{ kettu: true }`). */
  onUserPrompt?(sessionId: string): void
  /** What a workflow step hears of its session; set once the task engine exists. */
  task?: TaskSessionHooksRef
  /** The workflow suggestions that wait for the user's answer in a session, which it counts. */
  cards?: {
    waiting(sessionId: string): number
    /** A turn started, so the suggestions that waited stop waiting on the session. */
    turnStarted(sessionId: string): void
  }
  timings?: Partial<SessionTimings>
  now?: () => number
}

type Failure =
  | { action: 'create' }
  | { action: 'load' }
  | { action: 'resume' }
  | { action: 'prompt'; content: UserContent[]; entryId: string | null; interSession?: boolean }

/** The port that sent a turn and the paired device it served then, null for a window's. */
export interface TurnSender {
  portId: string
  device: PortDevice | null
}

interface TurnCacheCheck {
  /** Whether the existing pre-send cache expiry notice already covered this turn's expiry. */
  knownExpiredBeforeSend: boolean
  /** Known cache TTL before the turn started, if any (from `expiryOf` / `knownExpiry`). */
  knownTtlBeforeSend: number | null
  /** Timestamp of the last request before this turn started, if any. */
  lastRequestAtBeforeSend: number | null
  /** Most recent request timestamp observed during this turn, for mid-turn TTL expiry checks. */
  lastObservedRequestAt: number | null
  /** Confirmed TTL expiry observed when cache was not already covered by the pre-send notice. */
  expiredMidTurn: boolean
  /** Confirmed compaction completed between the baseline turn and the end of this turn. */
  compacted: boolean
  /** Number of model requests observed during this turn. */
  requestCount: number
}

interface Turn {
  startedAt: number
  /** Start of the active reply segment, reset on wakeup or follow-up after background wait. */
  segmentStartedAt: number
  /** Whether the current reply segment already emitted `turn_end` upon entering background wait. */
  settledByWait: boolean
  /** Entry id of the `turn_end` emitted on background wait so `endTurn` can attach usage to it. */
  waitingTurnEndId: string | null
  /** As the user wrote it, with the attachments as their records show them. */
  content: UserContent[]
  /** The message as it came in, given back when the turn fails before the agent added anything. */
  written: UserContent[]
  /** The records the prompt was sent with, released as the turn ends unless it is given back. */
  attachments: string[]
  /** The user entry the turn started with, which shows how its attachments went. */
  entryId: string | null
  /** Steered caller prompt entry that should trigger a completion report when this turn ends. */
  reportEntryId?: string
  /** Set when `stop_session` cancels this turn so no redundant stop report wakes the caller. */
  suppressReport?: boolean
  /** The window or device that sent the message, which a failed turn gives it back to. */
  portId: string | null
  ended: boolean
  cancelRequested: boolean
  fallback: ReturnType<typeof setTimeout> | null
  /** The agent reported a request of the session's thread during the turn. */
  requested: boolean
  /** The agent started it between the host's turns, with no message, and says when it ends. */
  byAgent: boolean
  /** True when this turn carries an inter-session message or child completion report. */
  interSession: boolean
  /** Whether the turn added visible output, work, or steered input to the thread. */
  hadOutput: boolean
  /** Told once it has ended, as an edit from a message waits for the turn it stops. */
  ends: (() => void)[]
  /** The next message the agent's tool suggested in the turn, shown once it ends normally. */
  suggestion: string | null
  /** Next-message suggestion outcome extracted from a hidden reply-tail marker. */
  markerSuggestion: { text: string | null; status: MarkerSuggestStatus } | null
  /** Snapshot and observed events for post-turn prompt cache hit-drop evaluation. */
  cacheCheck: TurnCacheCheck
  /** Kettu-initiated automatic `/compact` turn triggered to recover from context overflow. */
  autoCompact?: {
    replay?: {
      content: UserContent[]
      written: UserContent[]
      entryId: string | null
      portId: string | null
      interSession: boolean
      userTurn: boolean
    }
    chosen?: boolean
    chosenInterSession?: boolean
    noticeId?: string | null
    reason?: string | null
  }
}

/** What `sessions.prepare` asks for: the agent and where the session will work. */
interface PrepareParams {
  agentId: AgentId
  projectPath: string | null
  parentId?: string
}

/** A session opened for a window's New session, outside the index until its first message. */
interface Prepared {
  portId: string
  /** The agent, folder and parent it was asked for, so a request for the same one reuses it. */
  key: string
  params: PrepareParams
  openedAt: number
  notices: StartNotice[]
  /** Settles once its values are set; rejects as the prepare fails. */
  opening: Promise<void>
  /** Its scratch folder was made for it, so it goes with it while still empty. */
  scratch: boolean
  /** Whether `newSession` was launched with the harness full-access flag. */
  fullAccess: boolean
  /** Resolves once an in-flight `adopt` either claims this session or declines it. */
  adopting: Promise<void> | null
  unwatch: (() => void) | null
}

/** A window's prepared sessions: the one New session shows, and the one opening in its place. */
interface PreparedSlot {
  current: Live | null
  next: Live | null
  /** The agent's settings changed since `current` opened, so a send waits for `next`. */
  stale: boolean
  /** The window's last prepare, which its agent refused until it signs in, as it asked for it. */
  refused: PrepareParams | null
}

interface PendingRequest {
  requestId: string
  toolEntryId: string
  options: PermissionOption[]
  questions?: PendingQuestion[]
  /** A plan to approve, whose answer names the mode it builds in. */
  plan: boolean
  elicitation?: PendingElicitation
  /** Raised while no turn ran, as a plan Codex proposes once its turn has ended. */
  outsideTurn: boolean
  /** The agent waits for nothing: the request outlasts its turn and never holds the session. */
  nonBlocking: boolean
  /** Kettu-synthesized session-level "Always allow in this session" metadata when offered. */
  sessionAllow?: {
    allowOnceId: string
    action: SessionAlwaysAllowAction
  }
  answer(answer: PermissionAnswer): void
}

/**
 * The mode of a session another session's agent, plugin, or workflow started: the starter's
 * server-verified rank (null for an unranked harness), the mode it asked for, the server-verified
 * host/project scope relationship, and the resolved ceiling once the agent's own mode is known.
 */
interface StartedModeHold {
  starter: ModeRank | null
  wanted: string | null
  scope: StartedScope
  ceiling: ModeRank | null
}

interface Live {
  id: string
  record: SessionRecord
  /** The library as the agent last attached with it, from `SessionMcp.libraryPrint`. */
  libraryPrint?: Record<string, string>
  saved: boolean
  thread: ThreadState
  seq: number
  queue: Patch[]
  timer: ReturnType<typeof setTimeout> | null
  lastFlushAt: number
  counter: number
  scope: TurnScope
  replaying: boolean
  turn: Turn | null
  /** For a subagent: whether its own work is running, from its last state. */
  childRunning: boolean
  childStartedAt: number | null
  mentioned: boolean
  permissions: Map<string, PendingRequest>
  /** Escalated work-session requests waiting for the user in this Bot main chat, by request id. */
  workRequests: Map<
    string,
    { entryId: string; workSessionId: string; permission: NonNullable<ToolEntry['permission']> }
  >
  /** Who answered the latest requests, by request id: a device, or null for a window. */
  answered: Map<string, FromDevice | null>
  /** Each waiting new origin's entry, by `originKey`. */
  origins: Map<string, string>
  /** Publish cards that outlived the turn that opened them, which no turn waits on. */
  lateCards: Set<string>
  /** Who answered the latest new origins, by entry id: a device, or null for a window. */
  originsAnswered: Map<string, FromDevice | null>
  /** Each first use of an app that waits for the user: its entry, by the request's id. */
  apps: Map<number, string>
  /** Who answered the latest first uses of apps, by entry id: a device, or null for a window. */
  appsAnswered: Map<string, FromDevice | null>
  /** Each setup a call waits on: its entry, by the request's id. */
  setups: Map<number, string>
  /** The step the agent asked the user to do on its page, and the first answer a client gave. */
  ask: {
    entryId: string
    answer: { outcome: ControlOutcome; device: FromDevice | null } | null
  } | null
  /** When each request that waits began to, by the id `waitingIds` gives it. */
  waitingSince: Map<string, number>
  /** The tool calls its thread runs now, for the summary's activity. */
  activity: ToolActivity
  /** Who sent the latest turn: a window's or a device's port, and the device it serves. */
  sender: TurnSender | null
  failure: Failure | null
  /** The sign-in notices it shows, settled once the agent reports it is signed in. */
  signInNotices: string[]
  unread: boolean
  /** The current error was in front of the user, so the row no longer marks it. */
  errorSeen: boolean
  connection: AgentConnection | null
  target: SessionTarget
  opening: Promise<void> | null
  /** `session/resume` for a session brought back from its stored thread, shared by its callers. */
  attaching: Promise<AgentConnection> | null
  /** Teardown of a stale or unresponsive connection that the next attach waits on. */
  detaching: Promise<void> | null
  /** Set while the session's tree closes, so no late update brings a child back. */
  closing: boolean
  /** Set while a native branch switch is in progress for this session. */
  switchingBranch?: boolean
  /** Set as it is deleted, or its project removed, so a start it interrupts fails `not_found`. */
  removing: boolean
  /** Each entry's position in the stored thread, which pages are read by. */
  positions: Map<string, number>
  nextPos: number
  /** Entries changed since the last checkpoint. */
  dirty: Set<string>
  /** The stored part of the session view changed since the last checkpoint. */
  sessionDirty: boolean
  /**
   * The next checkpoint replaces the stored thread: after a replay, or a write that failed after
   * which another had gone.
   */
  rewrite: boolean
  /** Checkpoints sent to the thread store, which the writes that fail compare. */
  writes: number
  /** 最近一次持久化写入的结果 Promise，用于子代理卸载前确认落盘完成。 */
  lastWrite: Promise<boolean>
  /** Writes that failed in a row, and when the next may go; 0 while they succeed. */
  writeFailures: number
  retryAt: number
  /** The thread says the disk is full, until a write succeeds again. */
  fullNoticed: boolean
  /** Entry id of the latest agent_stopped notice emitted by failTurn, for exit-detail enrichment. */
  cutNoticeId: string | null
  /** A replay failed partway, so the thread is not stored until one completes. */
  partial: boolean
  /** A replay resolved with zero entries, so an empty snapshot is not cached until entries arrive. */
  emptyReplay: boolean
  /** Bytes of sent attachments for the next checkpoint, by hash. */
  blobs: Map<string, StoredBlob>
  /** The entries the host keeps while a replay rebuilds the thread, which the agent does not send. */
  keeper: ReplayKeeper | null
  /** Linked plan step session ids snapshotted before a replay reset so step-to-child links survive replay. */
  replayPlanItems: PlanItem[] | null
  checkpointTimer: ReturnType<typeof setTimeout> | null
  /** Something was sent or set since it went live; one only opened to read is let go sooner. */
  used: boolean
  /** It attached as the user started typing, before anything was sent. */
  typed: boolean
  /** A new session's first message, in its thread already, to send once the session has started. */
  first: {
    content: UserContent[]
    entryId: string
    from?: FromSession
    device?: FromDevice
    kettu?: true
    portId?: string
  } | null
  /** A first message that waits for its worktree's preparation, which sends it. */
  heldFirst: Live['first']
  /** Who queued each waiting prompt, by item id; apart from the queue, which every client sees. */
  queuedBy: Map<string, string>
  /** Client UI language (BCP 47 tag) of each waiting prompt, by item id. */
  queuedLanguages: Map<string, string>
  /**
   * Lifecycle callbacks and due-checks for waiting prompts Kettu queued itself (such as workflow
   * round handoffs or step reminders), keyed by queued item id.
   */
  kettuQueued: Map<string, KettuQueuedMeta>
  /** Active interruptible waits (such as clock.sleep or Claude's Sleep) in the running turn. */
  interruptibleWaits: Set<string>
  /** Prevents concurrent interruptible-wait wakeups on the same session. */
  wakingInterruptible: boolean
  /** The last turn began with the user's own message, which owes no step report. */
  userTurn: boolean
  /** The message that gave the session its first title, for a written title, and its tries. */
  titlePrompt: UserContent[] | null
  /** UI language (BCP 47 tag) of the client that sent `titlePrompt`, or null to use host locale. */
  titleLanguage: string | null
  titleWriting: boolean
  titleFailedAt: number | null
  /** Whether upstream English title localization has already been attempted for this session. */
  titleLocalizationAttempted: boolean
  /** The second read of an agent's listed title, while it may still be writing it. */
  listedTitleTimer: ReturnType<typeof setTimeout> | null
  /** The values New session chose, set once `session/new` answers, also after a sign-in. */
  startValues: Record<string, string | boolean>
  /** Categories explicitly configured by a Bot so external folder default changes never strip them. */
  explicitStartCategories?: Set<ConfigOption['category']>
  /** Option ids in `startValues` that came from defaults/inheritance and must not be remembered. */
  skipRememberKeys?: Set<string>
  /** Mode option ids populated solely from remembered state, dropped silently if unoffered. */
  rememberedModeKeys?: Set<string>
  /** Mode option ids auto-inherited from a parent session, re-clamped against live `session/new` choices. */
  inheritedModeKeys?: Set<string>
  /** A turn the host ended after a Stop the agent did not confirm, until its prompt is answered. */
  unansweredCancel: Turn | null
  /**
   * Work runs on after its tool call ended. An agent that says when that work ends sets it back;
   * for one that does not, it stays set until the agent exits.
   */
  background: boolean
  /** The agent sent its full list of background work, background subagents among it. */
  backgroundListed: boolean
  /** What runs on after its turn as its last summary said, in JSON. */
  stillShown: string
  /** Jobs the agent scheduled to wake the session later, such as cron and /loop wakeups. */
  scheduled: number
  /** Why it last kept its agent while idle, so a change of reason is logged once. */
  held: string | null
  /** The agent runs a turn of its own, which shows as the session's once no other turn runs. */
  agentTurn: boolean
  /** Prevents concurrent auto-steering while the session is waiting on background work. */
  autoSteering: boolean
  /** Set while it is a prepared session, not yet in the index. */
  prepared: Prepared | null
  /** A run's session: the mode it must start in, its scope, and its first turn's course. */
  routineMode: string | null
  routineScope: PermissionScope | null
  routineTurnStarted: boolean
  routineTurnEnded: boolean
  /** Set while a Bot's message runs in this user session under `routineScope`, cleared at its end. */
  botTurn: boolean
  /** A session another session's agent or a workflow started: what its mode is held to. */
  startedMode: StartedModeHold | null
  /** Task-level permission policy handed to a workflow step session, if any. */
  taskPermission: TaskPermissionPolicy | null
  /** True when this task step session lacks Kettu MCP and reports via a fenced JSON block. */
  stepStructuredReport: boolean
  /** Fallback first-turn prompt used if a task step session attaches without Kettu MCP. */
  stepFallbackPrompt: string | null
  /** Session-scoped in-memory auto-allow for Kettu-gated Pi workflow step sessions. */
  sessionAlwaysAllow: boolean
  /** Since when nothing has needed its agent, and since when no port has shown it in front. */
  idleSince: number | null
  hiddenSince: number | null
  releaseTimer: ReturnType<typeof setTimeout> | null
  /** 已结束子代理的延迟卸载定时器。 */
  unloadTimer: ReturnType<typeof setTimeout> | null
  /** 当前 agy 进程周期内累计完成的不同子代理 ID 集合，用于触发空闲热回收。 */
  agyCompletedSubagentIds: Set<string>
  /** Deferred release reason queued while this session was busy or held; released once idle. */
  releaseAfterIdle: string | null
  /** The version of the harness's program its agent runs, when the agent says. */
  harnessVersion: string | null
  /**
   * Set as it resumes within its prompt cache's lifetime, until its first request says how much
   * of the cache it read: the context it had before, in tokens.
   */
  resumeRead: { before: number; lastRequestAt: number; expiresAt: number } | null
  /** Most recent completed turn's measured prompt cache sample, used as baseline for the next turn. */
  lastCacheSample: CacheSample | null
  /** Whether a compaction completed after the latest baseline turn. */
  compactedSinceBaseline: boolean
  /** Guard preventing repeated auto-compact loops within one context-overflow episode. */
  contextOverflowCompactTried: boolean
  /** Prevents duplicate standalone context-overflow notices within one overflow episode. */
  contextOverflowNoticeShown: boolean
  /** When its model list was last read again, and the read running now. */
  modelsReadAt: number | null
  modelsRead: Promise<void> | null
  /** The models a read again added to a list its agent process gave when it attached. */
  refreshedModels: Set<string>
  contextTimer: ReturnType<typeof setTimeout> | null
  contextDueAt: number
  contextDirty: boolean
  /** A read due though no port shows the session, as after its turn ended. */
  contextOwed: boolean
  contextRevision: number
  contextFailures: number
  contextReadAt: number
  /** Incremented whenever the agent directly reports usage or rewinds it; prevents stale context reads from reverting it. */
  usageVersion: number
  /** The usageVersion that the current `context.breakdown` was measured against. */
  contextUsageVersion: number
  /** Latest accepted disk breakdown, preserved across pending clears to detect stale pre-compaction reads. */
  lastBreakdown: ContextBreakdown | null
  /** Latest completed main-thread request, preserved when checkpointing mid-request. */
  lastCompletedRequest: SessionLastRequest | null
  /** The agent that asked for this session to be archived once its running turn ends. */
  archiveAfterTurn: string | null
  /** Send now stopped the running turn, so the queue's first prompt goes when the turn ends. */
  sendNext: boolean
  /** Urgent inter-session `send_message(..., now: true)` stopped the turn and goes first next. */
  sendNextInterSession: boolean
  /** Inter-session reports and tool messages waiting outside the user-visible composer queue. */
  pendingInterSession: QueuedPrompt[]
  /** Micro-batch timer coalescing simultaneous inter-session reports into one delivery. */
  interSessionTimer: ReturnType<typeof setTimeout> | null
  /** Serializes concurrent async inter-session steering/delivery attempts on this session. */
  deliveringInterSession: boolean
  /** The entries an edit from a message took out, at their positions, while `record.rewound` holds. */
  setAside: PositionedEntry[] | null
  /** The set-aside entries changed since the last checkpoint, which writes them whole. */
  setAsideDirty: boolean
  /** The position the next checkpoint drops the stored thread from, as an edit cut it there. */
  cutAt: number | null
  /** The cut of the agent's own session for an edit, while it runs. */
  rewinding: Promise<void> | null
}

interface KettuQueuedMeta {
  due?: () => boolean
  wakeInterruptible?: boolean
  onDelivered?: () => void
  onDropped?: () => void
}

const TITLE_LENGTH = 60
/** Release reason logged when an agent's sign-in or account changes. */
const ACCOUNT_CHANGED_REASON = 'account changed'
const PROJECT_ALLOWED_REASON = "the folder's own settings allowed"

/** What an attach hands on of what the session's folder declares. */
interface ProjectState {
  servers: FolderServer[]
  trusted: boolean
  declared: string[]
}

/** What a card for a folder asks about: servers by digest, and one harness's settings. */
interface ProjectAsk {
  servers: FolderServer[]
  settings: FolderSettings | null
  files: string[]
  /** The servers the harness runs itself once the folder's settings may apply. */
  selfRun?: string[]
}

/** A session's open card for its folder, with what its answer is kept for. */
interface ProjectCard {
  entryId: string
  folder: string
  servers: AnsweredServer[]
  settings: { harness: HarnessId; digest: string } | null
}

const CLAUDE_HELPERS: ReadonlySet<string> = new Set(HELPER_SETTINGS)

/** A Claude Code hook, helper command or variable as the folder's card lists it. */
function hookItem(hook: DeclaredHook): DeclaredItem {
  if (hook.event === 'env') return { kind: 'env', target: hook.target }
  if (CLAUDE_HELPERS.has(hook.event)) {
    return { kind: 'command', target: `${hook.event}: ${hook.target}` }
  }
  return { kind: 'hook', target: hook.target ? `${hook.event}: ${hook.target}` : hook.event }
}
// Titles from `session/list`, kept for an import that follows; bounded like every cache here.
const LISTED_SESSIONS = 1_000
// The sessions a search of the conversations returns, the most recently changed first.
const SEARCH_SESSIONS = 100
// The messages a find in one session lists, the newest when it has more.
const FIND_MESSAGES = 500
// Requests whose answerer a session remembers, so a late answer hears where it was answered.
const ANSWERS_KEPT = 50
// Marks a session whose reports are paused until the user writes there.
const PAUSED = -1

/**
 * A new origin's request by who asks it, `owner` being '' for main and a device's port for a
 * desktop app's page, since each numbers its own requests.
 */
function originKey(owner: string, requestId: number): string {
  return `${owner}:${requestId}`
}

const MINUTE = 60_000
// A session's model list is read again when its menu opens, at most this often.
const MODELS_FRESH_MS = MINUTE
/** How long a prompt cache lasts when the agent's own records do not say. */
const CACHE_TTL_MS = 5 * MINUTE
/** A session used outside Kettu longer ago than this has no cache left worth carrying over. */
const OUTSIDE_WINDOW_MS = 60 * MINUTE
/** How often a shown Claude Code session is looked at for a program outside Kettu holding it. */
const FOLLOW_MS = 3_000

/** How long after a window resets Kettu waits before it carries a session on. */
const CONTINUE_AFTER_RESET_MS = 30_000
/** How soon after the host starts a continuation that is already due goes, so startup stays fast. */
const CONTINUE_AFTER_START_MS = 10_000
/** How long a continuation waits before it reads the limits again while a window still reads reached. */
const CONTINUE_RETRY_MS = MINUTE
/** How many times it reads again before it leaves the session to the user. */
const CONTINUE_RETRIES = 5

/** What a session is sent to carry on once the window that stopped it has reset. */
const CONTINUE_PROMPT =
  'The plan limit that stopped your last turn has reset. Continue the work from where you left off.'

/** What a session is sent when retrying a failed segment after an earlier `turn_end` already settled the user's message. */
const RETRY_CONTINUE_PROMPT =
  'The previous turn failed before finishing. Continue the work from where you left off without repeating completed work.'

/** Origins eligible for host-restart interrupted-session capture, reconciliation, and explicit resume. */
function isRecoverableInterruptedOrigin(origin: SessionRecord['origin']): boolean {
  return origin === 'user' || origin === 'bot_main' || origin === 'bot_work'
}

/** Builds a side-effect-safe continuation prompt when the user explicitly resumes an interrupted session. */
function interruptedResumePrompt(interrupted: SessionInterrupted): string {
  if (interrupted.waitingForUser) {
    return 'Kettu restarted while this session was waiting for user approval or input. Review the current workspace state, avoid repeating any already-completed side effects, and tell me what still needs confirmation or continue from where you left off.'
  }
  if (interrupted.waitingBackground) {
    if (interrupted.reason === 'update') {
      return 'Kettu restarted to install an update while this session was waiting on background tasks or subagents. Check the current workspace and background work state, avoid repeating any already-completed side effects, and restart or continue any unfinished work.'
    }
    if (interrupted.reason === 'crash') {
      return 'Kettu exited unexpectedly while this session was waiting on background tasks or subagents. Check the current workspace and background work state, avoid repeating any already-completed side effects, and restart or continue any unfinished work.'
    }
    return 'Kettu restarted while this session was waiting on background tasks or subagents. Check the current workspace and background work state, avoid repeating any already-completed side effects, and restart or continue any unfinished work.'
  }
  if (interrupted.reason === 'update') {
    return 'Kettu restarted to install an update while you were working. Review the current workspace state to avoid repeating any already-completed side effects, then continue the task from where you left off.'
  }
  if (interrupted.reason === 'crash') {
    return 'Kettu exited unexpectedly while you were working. Review the current workspace state to avoid repeating any already-completed side effects, then continue the task from where you left off.'
  }
  return 'Kettu restarted while you were working. Review the current workspace state to avoid repeating any already-completed side effects, then continue the task from where you left off.'
}

/** When the session's prompt cache expires, from its main thread's latest request, if any. */
function cacheExpiresAt(live: Live): number | null {
  const cache = live.thread.session.usage?.cache
  return cache ? cache.lastRequestAt + (cache.ttl ?? CACHE_TTL_MS) : null
}

/**
 * Claude Code takes its effort from the command line it resumes with, not from the session, so a
 * resumed session's effort and model go out again even when they look unchanged. A default needs
 * nothing: it is what that command line resolves to.
 */
function resentOnResume(
  agentId: AgentId,
  values: Record<string, string | boolean>,
): ReadonlySet<string> | undefined {
  if (harnessOf(agentId) !== 'claude-code') return undefined
  const { model, effort } = CLAUDE_OPTION_IDS
  const resent = new Set<string>()
  if (values[model] !== undefined && values[model] !== CLAUDE_DEFAULT_MODEL) resent.add(model)
  if (values[effort] !== undefined && values[effort] !== CLAUDE_DEFAULT_EFFORT) resent.add(effort)
  return resent
}

/** What a Routine card's notification says the agent wants, by the card's action. */
const ROUTINE_ATTENTION = {
  create: 'attention.routineCreate',
  update: 'attention.routineUpdate',
  delete: 'attention.routineDelete',
  run: 'attention.routineRun',
} as const satisfies Record<RoutineAction, HostKey>

const BOT_ATTENTION: Record<BotChangeAction, HostKey> = {
  create: 'attention.botCreate',
  update: 'attention.botUpdate',
  delete: 'attention.botDelete',
  role_edit: 'attention.botRoleEdit',
}

/** The requests that wait for the user: permissions, escalated work requests, new sites, first uses of apps and setups. */
function waitingCount(live: Live): number {
  return (
    live.permissions.size +
    live.workRequests.size +
    live.origins.size +
    live.apps.size +
    live.setups.size +
    (live.ask ? 1 : 0)
  )
}

/** The entries of what waits, in thread order: the same requests `waitingCount` counts. */
function waitingEntries(live: Live): ThreadEntry[] {
  const ids = new Set([
    ...[...live.permissions.values()].map(({ toolEntryId }) => toolEntryId),
    ...[...live.workRequests.values()].map(({ entryId }) => entryId),
    ...live.origins.values(),
    ...live.apps.values(),
    ...live.setups.values(),
    ...(live.ask ? [live.ask.entryId] : []),
  ])
  const at = (id: string): number => live.positions.get(id) ?? Number.MAX_SAFE_INTEGER
  return [...ids]
    .sort((a, b) => at(a) - at(b))
    .flatMap((id) => {
      const entry = live.thread.byId[id]
      return entry ? [entry] : []
    })
}

/** The latest plan's progress; null without a plan, or for one without steps. */
function planProgress({ order, byId }: ThreadState): PlanProgress | null {
  for (let i = order.length - 1; i >= 0; i--) {
    const entry = byId[order[i]!]
    if (entry?.kind !== 'plan') continue
    const { items } = entry
    if (items.length === 0) return null
    const index = items.findIndex((item) => item.status === 'in_progress')
    let lastDoneIndex = -1
    for (let j = items.length - 1; j >= 0; j--) {
      if (items[j]!.status === 'completed') {
        lastDoneIndex = j
        break
      }
    }
    return {
      done: items.filter((item) => item.status === 'completed').length,
      total: items.length,
      current: index === -1 ? null : { index, text: firstLine(items[index]!.content) },
      ...(lastDoneIndex === -1
        ? {}
        : {
            lastCompleted: { index: lastDoneIndex, text: firstLine(items[lastDoneIndex]!.content) },
          }),
    }
  }
  return null
}

/** The window that stopped a turn, as its summary names it. */
function lastTurnLimit(status: AgentStatus, limit: PlanLimit): LastTurnLimit {
  return {
    window: limit.window,
    label: limit.label,
    account: status.account?.label || status.name,
    resetsAt: limit.resetsAt,
  }
}

/** Whether a patch can change the latest plan, which the session's summary carries. */
function changesPlan(thread: ThreadState, patch: Patch): boolean {
  if (patch.op === 'entry.add') return patch.entry.kind === 'plan'
  if (patch.op === 'entry.update') return thread.byId[patch.id]?.kind === 'plan'
  return patch.op === 'thread.reset' || patch.op === 'thread.truncate'
}

/** Notes when each of `ids` began to wait, and forgets the requests that no longer do. */
function stampWaiting(live: Live, ids: readonly string[], now: number): void {
  const current = new Set(ids)
  for (const id of live.waitingSince.keys()) if (!current.has(id)) live.waitingSince.delete(id)
  for (const id of ids) if (!live.waitingSince.has(id)) live.waitingSince.set(id, now)
}

/** The ids of what waits: each permission's request id, and the entry id of the others. */
function waitingIds(live: Live): string[] {
  return [
    ...live.permissions.keys(),
    ...live.workRequests.keys(),
    ...live.origins.values(),
    ...live.apps.values(),
    ...live.setups.values(),
    ...(live.ask ? [live.ask.entryId] : []),
  ]
}

/** A first use of an app that waits for the user, and the first answer a window or device gave. */
interface AppRequest {
  sessionId: string
  entryId: string
  answer: { decision: ComputerAppDecision; device: FromDevice | null } | null
}

/** A new origin that waits for the user, and the first answer a window or device gave it. */
interface OriginRequest {
  sessionId: string
  entryId: string
  owner: string
  requestId: number
  answer: { decision: BrowserOriginDecision; device: FromDevice | null } | null
}

/** The page an answer to a new origin goes to: main's for '', else a desktop app's port. */
export interface OriginTarget {
  owner: string
  requestId: number
}

/** The first line of the first text, cut to 60 characters: the title until the agent sends one. */
/**
 * The folder a session works in: its worktree's when it has one, else its project's. A worktree
 * that was removed or did not read is never swapped for the project's folder.
 */
export function workDir(record: Pick<SessionRecord, 'projectPath' | 'worktree'>): string {
  return record.worktree ? (record.worktree.cwd ?? record.worktree.path) : record.projectPath
}

/**
 * Whether `canonical` is allowed by a session record's worktree whitelist:
 * - Single-repo worktrees and agent worktrees allow exact path matches;
 * - Multi-repo task folders allow the container root, `cwd`, each linked repository root,
 *   and paths nested inside the container or any linked repository root.
 */
export function isWorktreeFolderAllowed(
  record: Pick<SessionRecord, 'worktree' | 'agentWorktree'>,
  canonical: string,
  platform: Platform,
): boolean {
  const key = pathKey(canonical, platform)
  const { worktree, agentWorktree } = record
  if (agentWorktree?.path && pathKey(agentWorktree.path, platform) === key) return true
  if (!worktree || worktree.path === '') return false
  if (pathKey(worktree.path, platform) === key) return true
  if (worktree.cwd && pathKey(worktree.cwd, platform) === key) return true
  if (worktree.removed === undefined && worktree.repositories && worktree.repositories.length > 0) {
    if (isInside(canonical, worktree.path, platform)) return true
    for (const repo of worktree.repositories) {
      if (pathKey(repo.path, platform) === key || isInside(canonical, repo.path, platform)) {
        return true
      }
    }
  }
  return false
}

function cloneWorktreeRecord(worktree: WorktreeRecord): WorktreeRecord {
  return {
    ...worktree,
    ...(worktree.repositories
      ? { repositories: worktree.repositories.map((entry) => ({ ...entry })) }
      : {}),
  }
}

async function isFolder(value: string): Promise<boolean> {
  if (value === '') return false
  try {
    return (await stat(value)).isDirectory()
  } catch {
    return false
  }
}

export function fallbackTitle(content: readonly UserContent[]): string | null {
  for (const item of content) {
    if (item.type !== 'text') continue
    const line = stripLegacyBotContext(item.text).trim().split('\n')[0]?.trim() ?? ''
    if (line === '') continue
    const chars = Array.from(line)
    return chars.length > TITLE_LENGTH ? chars.slice(0, TITLE_LENGTH).join('').trimEnd() : line
  }
  return null
}

/** Strips any leading Kettu preamble tag from a stored or agent-supplied session title. */
function sanitizedTitle(title: string | null): string | null {
  if (title === null) return null
  const cleaned = titleWithoutAhead(title)
  return cleaned === '' ? null : cleaned
}

/**
 * Asks a Bot work session to save what it learned in the turn that finishes its work, so it costs
 * no extra turn. Outside work read other people's text, so its write waits for the user's card.
 */
function botMemoryOnFinish(external: boolean): string {
  return (
    'When this work is done, in the same last turn, save what you learned that will help this ' +
    "Bot's later work (where things are, what worked, what to avoid) with `remember` at layer " +
    'bot, or update the entry that already covers it; skip it when nothing new was learned, and ' +
    'never save secrets or the details of this one job. ' +
    (external
      ? 'This work came from outside, so each write is shown to the user as a card and saved only once they accept.'
      : 'The write is saved at once; the user sees it in the thread and can undo it.')
  )
}

/** Strips legacy `<kettu-bot-context>` preambles from user entries, keeping the input array when unchanged. */
/** Strips legacy `<kettu-bot-context>` preambles and any stray reply-tail suggestion markers. */
function sanitizeEntry(entry: ThreadEntry): ThreadEntry {
  const withoutBot = stripLegacyBotContextFromEntry(entry)
  if (withoutBot.kind !== 'agent' || !withoutBot.markdown.includes('<!--')) return withoutBot
  const stripped = stripSuggestionMarker(withoutBot.markdown)
  if (stripped.text === withoutBot.markdown) return withoutBot
  return { ...withoutBot, markdown: stripped.text }
}

function sanitizeEntries(entries: ThreadEntry[]): ThreadEntry[] {
  let out: ThreadEntry[] | null = null
  entries.forEach((entry, index) => {
    const cleaned = sanitizeEntry(entry)
    if (cleaned !== entry) {
      out ??= entries.slice(0, index)
      out.push(cleaned)
    } else if (out) {
      out.push(entry)
    }
  })
  return out ?? entries
}

/** Strips legacy preambles and stray suggestion markers from positioned stored entries without extra copies. */
function sanitizePositioned(entries: PositionedEntry[]): PositionedEntry[] {
  let out: PositionedEntry[] | null = null
  entries.forEach((item, index) => {
    const cleaned = sanitizeEntry(item.entry)
    if (cleaned !== item.entry) {
      out ??= entries.slice(0, index)
      out.push({ ...item, entry: cleaned })
    } else if (out) {
      out.push(item)
    }
  })
  return out ?? entries
}

/** The ids of the attachments a prompt's content names. */
function attachmentIds(content: readonly UserContent[]): string[] {
  return content.flatMap((item) =>
    item.type === 'ref' && item.ref.kind === 'attachment' ? [item.ref.attachment.id] : [],
  )
}

/** Thread entry kinds that are external records rather than output of a running turn. */
const NON_TURN_OUTPUT_KINDS: ReadonlySet<ThreadEntry['kind']> = new Set([
  'turn_end',
  'git',
  'task_delivery',
  'remote_delegation',
  'takeover',
  'session_message',
])

/** Whether a patch applied during a turn adds visible output, work, or steered input to it. */
function isTurnOutputPatch(thread: ThreadState, patch: Patch): boolean {
  if (patch.op === 'entry.add') {
    if (NON_TURN_OUTPUT_KINDS.has(patch.entry.kind)) return false
    if (patch.entry.kind === 'agent') {
      return patch.entry.markdown !== '' || patch.entry.attachments.length > 0
    }
    if (patch.entry.kind === 'thought') return patch.entry.markdown !== ''
    return true
  }
  if (patch.op === 'entry.appendText' && patch.text !== '') {
    const kind = thread.byId[patch.id]?.kind
    return kind === 'agent' || kind === 'thought'
  }
  if (patch.op === 'entry.appendOutput' && patch.text !== '') {
    return thread.byId[patch.id]?.kind === 'tool'
  }
  if (patch.op === 'entry.update') {
    const entry = thread.byId[patch.id]
    if (!entry) return false
    if (entry.kind === 'plan') return true
    if (entry.kind === 'agent') {
      const changes = patch.changes as Partial<Extract<ThreadEntry, { kind: 'agent' }>>
      return (
        (typeof changes.markdown === 'string' && changes.markdown !== '') ||
        (Array.isArray(changes.attachments) && changes.attachments.length > 0)
      )
    }
  }
  return false
}

/** Whether the agent added no message, thought, tool call or plan after the user entry `entryId`. */
function agentAddedNothing(
  thread: Pick<ThreadState, 'order' | 'byId'>,
  entryId: string | null,
): boolean {
  const at = entryId ? thread.order.indexOf(entryId) : -1
  if (at < 0) return false
  return thread.order.slice(at + 1).every((id) => {
    const kind = thread.byId[id]?.kind
    return kind !== 'agent' && kind !== 'thought' && kind !== 'tool' && kind !== 'plan'
  })
}

/** Attachments referenced by one queued prompt. */
export function promptAttachmentIds(item: Pick<QueuedPrompt, 'content'>): string[] {
  return item.content.flatMap((c) =>
    c.type === 'ref' && c.ref.kind === 'attachment' ? [c.ref.attachment.id] : [],
  )
}

/**
 * Picks where an unqueued prompt returns inside the live queue: before its former successor if
 * still queued, else right after its former predecessor, else clamped to its original index.
 */
export function restoreQueueIndex(
  queue: readonly Pick<QueuedPrompt, 'id'>[],
  anchor: { index: number; beforeId: string | null; afterId: string | null },
): number {
  if (anchor.beforeId !== null) {
    const beforeIndex = queue.findIndex((item) => item.id === anchor.beforeId)
    if (beforeIndex !== -1) return beforeIndex
  }
  if (anchor.afterId !== null) {
    const afterIndex = queue.findIndex((item) => item.id === anchor.afterId)
    if (afterIndex !== -1) return afterIndex + 1
  }
  return Math.max(0, Math.min(anchor.index, queue.length))
}

/** Safety ceiling for an unqueued prompt held for undo if the renderer closes before discarding it. */
const HELD_UNQUEUED_TTL_MS = 5 * 60_000

interface HeldUnqueuedPrompt {
  item: QueuedPrompt
  index: number
  beforeId: string | null
  afterId: string | null
  queuedBy?: string
  queuedLanguage?: string
  kettuMeta?: KettuQueuedMeta
  timer: ReturnType<typeof setTimeout>
}

/** The attachments that sessions' queued prompts hold, which go with the sessions. */
function queuedAttachments(records: readonly SessionRecord[]): string[] {
  return records.flatMap((record) => (record.queue ?? []).flatMap(promptAttachmentIds))
}

function entryHolds(entry: ThreadEntry, text: string): boolean {
  if (entry.kind === 'agent') return entry.markdown.includes(text)
  if (entry.kind === 'user') {
    return entry.content.some((part) => part.type === 'text' && part.text.includes(text))
  }
  return false
}

/** The values a session's last request outside Kettu ran with, to take on its first attach. */
function outsideValuesOf(last: LastRequest): OutsideValues | null {
  const values: OutsideValues = {
    ...(last.model ? { model: last.model } : {}),
    ...(last.effort ? { effort: last.effort } : {}),
    ...(last.fast !== null ? { fast: last.fast } : {}),
    ...(last.mode ? { mode: last.mode } : {}),
  }
  return Object.keys(values).length > 0 ? values : null
}

/** The choice of a Claude Code model option that runs the model `id` names, suffix and all. */
function claudeModelChoice(option: ConfigOption, id: string): string | null {
  const choices = option.choices ?? []
  const named = (value: string | undefined): boolean =>
    value !== undefined && value.toLowerCase() === id.toLowerCase()
  const current = choices.find((choice) => choice.value === option.value)
  if (current && (named(current.modelId) || named(current.value))) return current.value
  return (
    choices.find((choice) => named(choice.modelId))?.value ??
    choices.find((choice) => named(choice.value))?.value ??
    null
  )
}

/**
 * The option values that make a Claude Code session's next request like its last one outside
 * Kettu: the model it named, its effort and fast mode, and its mode unless that was full access,
 * which is never taken.
 */
function outsideOptionValues(
  config: readonly ConfigOption[],
  outside: OutsideValues,
): { values: Record<string, string | boolean>; fullAccess: boolean } {
  const values: Record<string, string | boolean> = {}
  const option = (id: string): ConfigOption | undefined => config.find((o) => o.id === id)
  const model = option(CLAUDE_OPTION_IDS.model)
  const modelValue = model && outside.model ? claudeModelChoice(model, outside.model) : null
  if (modelValue !== null) values[CLAUDE_OPTION_IDS.model] = modelValue
  const effort = option(CLAUDE_OPTION_IDS.effort)
  if (effort && outside.effort && isValueOf(effort, outside.effort)) {
    values[CLAUDE_OPTION_IDS.effort] = outside.effort
  }
  if (option(CLAUDE_OPTION_IDS.fast) && outside.fast !== undefined) {
    values[CLAUDE_OPTION_IDS.fast] = outside.fast
  }
  const fullAccess = outside.mode === 'bypassPermissions'
  const mode = option(CLAUDE_OPTION_IDS.mode)
  if (mode && outside.mode && !fullAccess && isValueOf(mode, outside.mode)) {
    values[CLAUDE_OPTION_IDS.mode] = outside.mode
  }
  return { values, fullAccess }
}

function agentValues(config: readonly ConfigOption[]): Record<string, string | boolean> {
  return Object.fromEntries(config.map((option) => [option.id, option.value]))
}

/** True when `config` only holds a synthetic Claude ultracode fallback added to an empty thread. */
function isSyntheticOnlyConfig(config: readonly ConfigOption[]): boolean {
  return config.length > 0 && config.every((option) => option.id === CLAUDE_OPTION_IDS.ultracode)
}

/** `config` with each option in `values` at that value when the option takes it. */
function chosenConfig(
  config: readonly ConfigOption[],
  values: Record<string, string | boolean>,
): ConfigOption[] {
  const byId = new Map<string, string | boolean>()
  for (const [id, raw] of Object.entries(values)) {
    const resolved = resolveStartOption(config, id, raw)
    if (resolved && isValueOf(resolved.option, resolved.value)) {
      byId.set(resolved.option.id, resolved.value)
    }
  }
  return config.map((option) => {
    const value = byId.get(option.id)
    return value !== undefined ? { ...option, value } : option
  })
}

const CONNECTED: ReadonlySet<SessionStatus> = new Set([
  'starting',
  'auth_required',
  'ready',
  'running',
  'awaiting_permission',
])

const WORKING_STATUSES: ReadonlySet<SessionStatus> = new Set([
  'starting',
  'running',
  'awaiting_permission',
])

type FinishedTool = ToolEntry & { status: 'completed' | 'failed' }

function githubReferenceKey(url: string): string | null {
  const ref = githubReferenceOf(url)
  if (!ref) return null
  const scope = ref.kind === 'stack' ? 'stack:' : ''
  return `${scope}${ref.owner}/${ref.repo}#${ref.number}`.toLowerCase()
}

function dismissedReferenceKeys(record: Pick<SessionRecord, 'dismissedReferences'>): Set<string> {
  const keys = new Set<string>()
  for (const url of record.dismissedReferences ?? []) {
    const key = githubReferenceKey(url)
    if (key) keys.add(key)
  }
  return keys
}

/** A row's pull requests: the ones it opened, newest first, then its branch's if not among them. */
function sessionPullRequests(
  record: SessionRecord,
  branchUrl: string | null,
  git: GitServiceApi | null,
): SessionPullRequest[] {
  const dismissed = dismissedReferenceKeys(record)
  const urls = [...(record.pullRequests ?? [])].reverse()
  if (branchUrl && !urls.includes(branchUrl)) urls.push(branchUrl)
  return urls.flatMap((url) => {
    const ref = githubReferenceOf(url)
    if (ref?.kind !== 'pull') return []
    const key = githubReferenceKey(url)
    if (key && dismissed.has(key)) return []
    const known = git?.knownPullRequest(url) ?? null
    return [
      {
        url,
        owner: ref.owner,
        repo: ref.repo,
        number: ref.number,
        state: known?.state ?? null,
        failing: known?.failing ?? false,
      },
    ]
  })
}

export class SessionManager {
  private readonly records = new Map<string, SessionRecord>()
  private readonly live = new Map<string, Live>()
  // Reports each session got since the user last wrote there; PAUSED once its notice is shown, so
  // a limit raised later lets none through before the user writes. In memory: a restart lets a
  // few more through, which the limit tolerates.
  private readonly reportsSent = new Map<string, number>()
  private readonly watchers = new Map<string, Set<string>>()
  // Port id to the sessions it shows in front, every pane of a split view in view.
  private readonly shown = new Map<string, Set<string>>()
  /** Each waiting new origin's session and entry, by `originKey`. */
  private readonly originRequests = new Map<string, OriginRequest>()
  /** Each device card's answer, by its entry id, which the waiting tool call takes. */
  private readonly deviceWaits = new Map<string, (answer: DeviceAccessAnswer) => void>()
  private readonly surfaceWaits = new Map<string, (answer: SurfaceAccessAnswer) => void>()
  /** Marketplace cards that wait for the user, by entry id. */
  private readonly marketWaits = new Map<string, (answer: MarketAnswer) => void>()
  /** Cards whose Publish is setting the account's publisher name, which a second answer waits out. */
  private readonly marketAnswering = new Set<string>()
  /** Settings cards that wait for the user, by entry id. */
  private readonly settingsWaits = new Map<string, (answer: SettingsAnswer) => void>()
  /** Routine cards that wait for the user, by entry id. */
  private readonly routineWaits = new Map<string, (answer: RoutineAnswer) => void>()
  /** MCP library cards that wait for the user, by entry id. */
  private readonly mcpWaits = new Map<string, (answer: McpAnswer) => void>()
  /** Pending Bot create/update/delete confirmation cards, indexed by entry id. */
  private readonly botWaits = new Map<string, (answer: BotAnswer) => void>()
  /** Pending Bot Just-In-Time target authorization cards, indexed by entry id. */
  private readonly botTargetWaits = new Map<string, (answer: BotTargetAccessAnswer) => void>()
  /** Pending Managed SSH access lease cards, indexed by entry id. */
  private readonly sshAccessWaits = new Map<string, (answer: SshAccessAnswer) => void>()
  /** Pending Managed SSH command execution cards, indexed by entry id. */
  private readonly sshExecWaits = new Map<string, (answer: SshExecAnswer) => void>()
  /** Pending Managed SSH canary rollout continuation cards, indexed by entry id. */
  private readonly sshRolloutWaits = new Map<string, (answer: SshRolloutAnswer) => void>()
  /** Turn completion waiters registered by automated PR AutoFix runs, indexed by session id. */
  private readonly autoFixTurnWaits = new Map<
    string,
    (outcome: { ok: boolean; error: string | null }) => void
  >()
  /** Hard timeout handles for headless AutoFix turns so an unresponsive agent cannot wedge a slot. */
  private readonly autoFixTurnTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Active headless AutoFix sessions whose out-of-scope permission requests auto-deny instead of hanging. */
  private readonly autoFixSessions = new Set<string>()
  /** Bot main sessions whose role/target config changed and need refreshed hidden wire context once. */
  private readonly dirtyBotContextSessions = new Set<string>()
  /** Blocking GenUI cards waiting for a user submission or dismissal, indexed by entry id. */
  private readonly genuiWaits = new Map<string, (answer: GenUiAnswer) => void>()
  /** Each first use of an app that waits, by the computer use service's request id. */
  private readonly appRequests = new Map<number, AppRequest>()
  /** Each session's card holding its folder's own servers and settings while it waits. */
  private readonly projectCards = new Map<string, ProjectCard>()
  /** The digest of what each session's notice last named. */
  private readonly projectNotices = new Map<string, string>()
  /** Memory proposals and writes being answered or taken back, by session and entry, with who. */
  private readonly memoryAnswers = new Map<string, FromDevice | null>()
  /** Each setup that waits, by the computer use service's request id, with who said Not now. */
  private readonly setupRequests = new Map<
    number,
    { sessionId: string; entryId: string; declinedBy: FromDevice | null }
  >()
  private readonly missing = new Set<string>()
  /** Worktrees being prepared or whose preparation failed, by path key. */
  private readonly preparing = new Map<string, Exclude<PrepareState, { state: 'ready' }>>()
  /** Worktrees whose folder was found gone, by path key, until they are made again. */
  private readonly missingWorktrees = new Set<string>()
  /** Repositories kept behind after a partial task-folder removal, by container path key. */
  private readonly keptWorktrees = new Map<string, WorktreeKeptRepository[]>()
  /**
   * New worktrees whose branch name their agent is writing, by path key, until it is settled, with
   * the template's other values they were made with.
   */
  private readonly branchNames = new Map<
    string,
    { naming: BranchNaming; values: { type?: string; issue?: string } }
  >()
  private readonly lastSummaries = new Map<string, string>()
  /** Reports a finished turn owes its starter, between the turn's end and the report's queueing. */
  private readonly reportsOwed = new Map<string, number>()
  /** Monotonic per-session stop epoch used to cancel in-flight report microtasks after `stop_session`. */
  private readonly reportStopEpoch = new Map<string, number>()
  /** Whether each started session last counted as unfinished work for its starter or parent. */
  private readonly busyShown = new Map<string, boolean>()
  /** 会话列表全局单调递增修订号，仅在公开列表（新增/变更/删除）发生变动时递增。 */
  private listRev = 0
  /** 每个公开会话最近一次列表变更对应的修订号。 */
  private readonly summaryRevs = new Map<string, number>()
  /** 公开会话的删除墓碑记录（按 rev 递增排列，按上限滑动截断）。 */
  private readonly removedLog: { id: string; rev: number; projectKey: string | null }[] = []
  /** 被淘汰墓碑的最大修订号；若客户端 `since < tombstoneFloorRev`，必须回退全量列表。 */
  private tombstoneFloorRev = 0
  /** `/context` reports running, by session id. */
  private readonly contextRuns = new Map<string, Promise<ContextBreakdown | null>>()
  private readonly contextEstimateRuns = new WeakMap<Live, Promise<ContextEstimates | null>>()
  /** The side question each session is answering, stopped through its controller. */
  private readonly sideRuns = new Map<string, AbortController>()
  /** The forks asked for a session's next-message suggestion, one at a time. */
  private readonly suggestRuns = new Map<string, AbortController>()
  /** Content-free counters for Antigravity hidden-marker next-message suggestions. */
  private readonly markerSuggestCounts: Record<MarkerSuggestStatus, number> = {
    hit: 0,
    miss: 0,
    malformed: 0,
  }
  /** What the last clear of each session's side chat emptied, for its undo. */
  private readonly sideCleared = new Map<string, SideChatEntry[]>()
  /** The most recently removed queued prompt per session held during its undo window. */
  private readonly unqueuedUndo = new Map<string, HeldUnqueuedPrompt>()
  /** Sessions whose outline titles are being written, and when the last failed for others. */
  private readonly titling = new Set<string>()
  private readonly summaryFailedAt = new Map<string, number>()
  /** In-flight manual AI title regenerations, coalesced per session id. */
  private readonly regeneratingTitles = new Map<string, Promise<{ title: string }>>()
  /** Monotonic per-session counter bumped on explicit title mutations to prevent stale AI overwrites. */
  private readonly titleMutationSeq = new Map<string, number>()
  /** The last `seq` of sessions that are not live, so a reopened session continues it. */
  private readonly seqs = new Map<string, number>()
  private readonly listed = new Map<
    string,
    { title: string | null; updatedAt: string | null; cwd: string | null }
  >()
  /** Sessions being brought back from their stored threads, by id. */
  private readonly reviving = new Map<string, Promise<Live>>()
  /** 正在按需从磁盘恢复到活跃内存的单个历史子代理，按会话 ID 去重。 */
  private readonly preparingSubagents = new Map<string, Promise<void>>()
  /** 正在通过独立临时 agy 进程单条回放的未缓存历史子代理，按会话 ID 去重。 */
  private readonly loadingSubagents = new Map<string, Promise<SessionSnapshot | null>>()
  /** Idle sessions being let go, by id. */
  private readonly releasing = new Map<string, Promise<void>>()
  /** Sessions currently running `closeAll`, by id, so revives wait until teardown finishes. */
  private readonly closing = new Map<string, Promise<void>>()
  /** Per-session serialization tail for config mutations so state and remembered values stay ordered. */
  private readonly configQueues = new Map<string, Promise<void>>()
  /** Running-session snapshot loaded from the prior host launch, consumed once at startup. */
  private previousRunning: RunningSessionsFile | null = null
  /** Last serialized running-session snapshot key to avoid redundant disk writes. */
  private lastRunningSnapshotKey: string | null = null
  /** Heartbeat timer refreshing `running-sessions.json` while any user turn is active. */
  private runningHeartbeatTimer: ReturnType<typeof setInterval> | null = null
  /** Guards against double-click duplicate prompts while an interrupted session is resuming. */
  private readonly resumingInterrupted = new Set<string>()
  /** Sessions currently applying a turn undo, preventing concurrent disk writes. */
  private readonly turnUndos = new Set<string>()
  /** A look at the idle limit is due once the current work is done. */
  private limitCheck = false
  /** Sessions let go for idleness since this host started, whose resume the cache guard checks. */
  private readonly idleReleased = new Set<string>()
  /** Sessions cleanly released while idle (`holdReason === null`), consumed on next attach/resume. */
  private readonly cleanIdleReleased = new Set<string>()
  /** Transcript reads waiting to run, by session id. */
  private readonly cacheReads = new Map<string, ReturnType<typeof setTimeout>>()
  /** Looks at the shown Claude Code sessions for a program outside Kettu that holds one. */
  private followTimer: ReturnType<typeof setInterval> | null = null
  private following = false
  private readonly timings: SessionTimings
  private readonly now: () => number
  private requestCounter = 0
  // A notification outlives the host that asked, so its answer must not fit the next run's ids.
  private readonly requestPrefix = `p${randomUUID().slice(0, 8)}-`
  private badgeCount = 0
  private waitingIds = '{}'
  private busyCounts: BusyCounts = { running: 0, waiting: 0 }
  /** Set once the host shuts down: the last checkpoints are written and no more follow. */
  private stopped = false
  /** The sessions in the index at launch: the only ones `removeEmpty` may remove. */
  private readonly atLaunch = new Set<string>()
  /** When `removeEmpty` ran, kept in the index; null before that. */
  private emptySessionsRemovedAt: number | null = null
  /**
   * Messages no session took, oldest first, until a window takes them back; one with a `portId`
   * is that port's while it is open, which no file keeps.
   */
  private returned: (ReturnedFile['messages'][number] & { portId?: string })[] = []
  /** The timers that carry sessions on once the window that stopped them resets, by session. */
  private readonly continues = new Map<string, ReturnType<typeof setTimeout>>()
  /** How many times a continuation re-armed because its window still read reached. */
  private readonly continueRetries = new Map<string, number>()
  /** Each window's prepared sessions, by port. */
  private readonly preparedSlots = new Map<string, PreparedSlot>()
  private emptyRemoval: Promise<void> | null = null
  /** Each session's pull requests as plugins were last told of them, by url: state and checks. */
  private readonly pullRequestsTold = new Map<string, Map<string, string>>()
  /** Storage write sources currently failing due to ENOSPC / disk full. */
  private readonly fullSources = new Set<string>()
  /** Timestamp of the last host-level disk-full attention notification, for cooldown throttling. */
  private diskFullAttentionAt = 0
  /** Server-authoritative identity of this host for cross-host scope checks. */
  readonly hostId: string
  /** Unsubscribe callbacks for direct JsonFile write observers owned by SessionManager. */
  private readonly fileWatchers: (() => void)[] = []

  constructor(private readonly deps: SessionManagerDeps) {
    this.hostId = deps.hostId ?? 'local'
    this.timings = { ...SESSION_TIMINGS, ...deps.timings }
    this.now = deps.now ?? Date.now
    deps.agents.hooks = {
      liveSessions: (agentId) => this.connectedCount(agentId),
      activeSessions: (agentId) => this.connectedCount(agentId, false),
      busySessions: (agentId) => this.busyCount(agentId),
      agentExited: (agentId, info) => this.agentExited(agentId, info),
      signedIn: (agentId) => this.agentSignedIn(agentId),
      accountChanged: (agentId) => this.accountChanged(agentId),
      optionsKnown: (agentId) => !deps.options || deps.options.known(agentId),
      optionsMeta: (agentId) => {
        const entry = deps.options?.get(agentId)
        if (!entry) return null
        return {
          observedAt: entry.observedAt,
          configFingerprint: deps.options?.configFingerprint(agentId) ?? null,
        }
      },
      optionsFingerprintSeen: (agentId, fingerprint) => {
        deps.options?.setConfigFingerprint(agentId, fingerprint)
      },
      optionsSeen: (agentId, config, folder) => {
        deps.options?.started(agentId, config, pathKey(folder, deps.platform))
      },
      dropPrepared: (agentId) => this.dropPreparedFor(agentId),
      configChanged: (agentId) => this.configChanged(agentId),
    }
    const watchFile = (file: { onWrite?: JsonFile<unknown>['onWrite'] } | undefined): void => {
      if (!file?.onWrite) return
      this.fileWatchers.push(
        file.onWrite((outcome) => {
          if (outcome.ok) this.noteDiskWriteSucceeded(outcome.file)
          else if (isDiskFullError(outcome.error)) this.reportDiskFull(outcome.file)
        }),
      )
    }
    watchFile(deps.file)
    watchFile(deps.returned)
  }

  async load(): Promise<void> {
    const file = await this.deps.file.load()
    let hasListed = false
    for (const record of file.sessions) {
      this.records.set(record.id, record)
      this.atLaunch.add(record.id)
      if (this.isListedOrigin(record.origin)) hasListed = true
    }
    if (hasListed) {
      if (this.listRev === 0) this.listRev = 1
      for (const record of file.sessions) {
        if (this.isListedOrigin(record.origin)) this.summaryRevs.set(record.id, this.listRev)
      }
    }
    this.emptySessionsRemovedAt = file.emptySessionsRemovedAt ?? null
    this.previousRunning = this.deps.runningSessions ? await this.deps.runningSessions.load() : null
    this.returned = (await this.deps.returned.load()).messages
    await this.deps.projectMcp?.load()
    await this.deps.projectHooks?.load()
    // A limit that reset while Kettu was closed still carries its sessions on, once.
    if (this.deps.settings().continueAfterLimit) {
      for (const record of this.records.values()) {
        const at = record.lastTurn?.reason === 'limit' ? record.lastTurn.continuesAt : undefined
        if (typeof at !== 'number') continue
        this.scheduleContinue(
          record.id,
          Math.max(at + CONTINUE_AFTER_RESET_MS, this.now() + CONTINUE_AFTER_START_MS),
        )
      }
    }
  }

  async flush(): Promise<void> {
    await Promise.all([
      this.deps.file.flush(),
      this.deps.runningSessions?.flush(),
      this.deps.returned.flush(),
      this.deps.projectMcp?.flush(),
      this.deps.projectHooks?.flush(),
      this.deps.options?.flush(),
      this.deps.prepared?.flush(),
    ])
  }

  // Lookups.

  private findByAcp(agentId: AgentId, acpSessionId: string): SessionRecord | undefined {
    for (const live of this.live.values()) {
      if (live.record.agentId === agentId && live.record.acpSessionId === acpSessionId)
        return live.record
    }
    for (const record of this.records.values()) {
      if (record.agentId === agentId && record.acpSessionId === acpSessionId) return record
    }
    return undefined
  }

  /** Whether a session lists the agent's own session as an earlier agent's, which it may take back. */
  private takenEarlier(agentId: AgentId, acpSessionId: string): boolean {
    const holds = (record: SessionRecord): boolean =>
      record.earlier?.some(
        (item) => item.agentId === agentId && item.acpSessionId === acpSessionId,
      ) === true
    for (const live of this.live.values()) if (holds(live.record)) return true
    for (const record of this.records.values()) if (holds(record)) return true
    return false
  }

  private recordOf(sessionId: string): SessionRecord {
    const record = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    if (!record) throw notFound(t('session.notFound'))
    return record
  }

  has(sessionId: string): boolean {
    return this.live.has(sessionId) || this.records.has(sessionId)
  }

  /** The titles of a project's sessions, which a fork's title is chosen to differ from. */
  private titlesIn(projectPath: string): Set<string> {
    const titles = new Set<string>()
    for (const id of new Set([...this.records.keys(), ...this.live.keys()])) {
      const record = this.live.get(id)?.record ?? this.records.get(id)
      if (record?.projectPath !== projectPath || record.origin === 'subagent') continue
      const title = this.title(id)
      if (title) titles.add(title)
    }
    return titles
  }

  /** The session's title, null for one without a title yet, undefined for one not in the index. */
  title(sessionId: string): string | null | undefined {
    const live = this.live.get(sessionId)
    const record = live?.record ?? this.records.get(sessionId)
    if (!record) return undefined
    return record.customTitle ?? sanitizedTitle(live ? live.thread.session.title : record.title)
  }

  /**
   * The session in memory attached through `connection` whose agent session is `id`, or the one
   * the agent's subagent `id` runs under.
   */
  sessionOf(connection: object, id: string): string | null {
    for (const live of this.live.values()) {
      if (live.connection !== connection || !live.connection) continue
      if (live.record.acpSessionId === live.connection.rootOf(id)) return live.id
    }
    return null
  }

  /** Whether the agent's session `id` is a subagent of a session attached through `connection`. */
  isSubagentCall(connection: object, id: string): boolean {
    for (const live of this.live.values()) {
      if (live.connection !== connection || !live.connection) continue
      const root = live.connection.rootOf(id)
      if (live.record.acpSessionId === root) return root !== id
    }
    return false
  }

  /** The session's running turn, for telling it from a later one; null between turns. */
  runningTurn(sessionId: string): object | null {
    const turn = this.live.get(sessionId)?.turn
    return turn && !turn.ended ? turn : null
  }

  /**
   * The session whose page a browser call drives: its own, or for a subagent the top-level
   * session it runs under, which has the page. Null for a session Kettu does not hold.
   */
  browserSession(sessionId: string): string | null {
    const record = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    if (!record) return null
    return sessionWithPage(record, (id) => this.live.get(id)?.record ?? this.records.get(id)).id
  }

  /** Who sent the session's latest turn, which its browser calls go to; null for none in memory. */
  browserSender(sessionId: string): TurnSender | null {
    return this.live.get(sessionId)?.sender ?? null
  }

  /** The project of the session whose page a browser call drives, or null when it has none. */
  sessionProject(sessionId: string): string | null {
    const record = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    return record?.projectPath ?? null
  }

  private children(parentId: string): SessionRecord[] {
    const ids = new Set<string>()
    const out: SessionRecord[] = []
    for (const record of [
      ...this.records.values(),
      ...[...this.live.values()].map((l) => l.record),
    ]) {
      if (record.parentId === parentId && !ids.has(record.id)) {
        ids.add(record.id)
        out.push(record)
      }
    }
    return out
  }

  /** Every sub-session below `sessionId`, deepest first. */
  private descendants(sessionId: string, origin?: SessionRecord['origin']): SessionRecord[] {
    const out: SessionRecord[] = []
    const visit = (id: string): void => {
      for (const child of this.children(id)) {
        if (origin && child.origin !== origin) continue
        visit(child.id)
        out.push(child)
      }
    }
    visit(sessionId)
    return out
  }

  private connectedCount(agentId: AgentId, includePrepared = true): number {
    let count = 0
    for (const live of this.live.values()) {
      if (!includePrepared && live.prepared) continue
      if (live.record.agentId === agentId && CONNECTED.has(live.thread.session.status)) count++
    }
    return count
  }

  /**
   * Whether `live` currently has active work (a running turn, pending user prompt/approval,
   * background command/timer, or running/waiting subagent).
   */
  private isSessionBusy(live: Live): boolean {
    if (live.closing && !live.connection && !live.turn && !live.agentTurn) return false
    if (
      live.prepared &&
      !live.turn &&
      !live.agentTurn &&
      !live.background &&
      live.scheduled === 0 &&
      waitingCount(live) === 0
    ) {
      return false
    }
    const { status, waitingBackground, background } = live.thread.session
    if (WORKING_STATUSES.has(status)) return true
    if (live.turn !== null || live.agentTurn) return true
    if (live.opening || live.attaching || live.rewinding) return true
    if (waitingCount(live) > 0) return true
    if (live.background || live.scheduled > 0 || waitingBackground === true) return true
    if ((background ?? []).some((task) => task.status === 'running')) return true
    if (this.sideRuns.has(live.id)) return true
    if (live.record.origin === 'subagent') {
      return live.childRunning
    }
    if (this.workingSubagents(live).length > 0) return true
    for (const record of this.descendants(live.id, 'subagent')) {
      const child = this.live.get(record.id)
      if (child && waitingCount(child) > 0) return true
    }
    return false
  }

  private busyCount(agentId: AgentId): number {
    let count = 0
    for (const live of this.live.values()) {
      if (live.record.agentId !== agentId) continue
      // Subagents attached to a live root are evaluated via `workingSubagents(root)` so the
      // parent's authoritative `backgroundListed` list prevents stale subagent state from pinning
      // busy forever; only evaluate orphaned subagents on their own.
      if (live.record.origin === 'subagent' && this.rootOf(live) !== null) continue
      if (this.isSessionBusy(live)) count++
    }
    return count
  }

  // Summaries and patches.

  private persistedUnread(record: SessionRecord): boolean {
    return record.lastViewedAt !== null && record.updatedAt > record.lastViewedAt
  }

  summary(sessionId: string): SessionSummary {
    const live = this.live.get(sessionId)
    const record = live?.record ?? this.recordOf(sessionId)
    const session = live?.thread.session
    const status: SessionStatus = session?.status ?? 'closed'
    // A suggestion waits in the cards file, so it counts whether the session is live or not.
    const permissionCount =
      (live ? waitingCount(live) : 0) + (this.deps.cards?.waiting(record.id) ?? 0)
    let attention: SessionAttention = 'none'
    if (permissionCount > 0) attention = 'permission'
    else if (status === 'failed' || (session?.error && status !== 'running' && !live?.errorSeen))
      attention = 'error'
    else if (live ? live.unread : this.persistedUnread(record)) attention = 'unread'
    const git = this.deps.git()
    const dismissed = dismissedReferenceKeys(record)
    const rawPr =
      record.branch && git
        ? (git.branchPullRequests(workDir(record)).get(record.branch) ??
          git.branchPullRequests(record.projectPath).get(record.branch) ??
          null)
        : null
    const rawPrKey = rawPr ? githubReferenceKey(rawPr.url) : null
    const pr = rawPr && (!rawPrKey || !dismissed.has(rawPrKey)) ? rawPr : null
    return {
      id: record.id,
      agentId: record.agentId,
      projectPath: record.projectPath,
      ...(record.projectOwner ? { projectOwner: record.projectOwner } : {}),
      ...(record.folders && record.folders.length > 1 ? { folders: [...record.folders] } : {}),
      scratch: this.deps.scratch.contains(record.projectPath),
      title: record.customTitle ?? sanitizedTitle(session ? session.title : record.title),
      status,
      attention,
      permissionCount,
      createdAt: record.createdAt,
      updatedAt: session?.updatedAt ?? record.updatedAt,
      parentId: record.parentId,
      origin: record.origin,
      routine: record.routine ?? null,
      task: record.task ?? null,
      bot: record.bot ?? null,
      description: record.description,
      missing: this.missing.has(record.id),
      branch: record.branch,
      pr: pr ? { number: pr.number, state: pr.state, url: pr.url } : null,
      prs: sessionPullRequests(record, pr?.url ?? null, git),
      ...(record.dismissedReferences && record.dismissedReferences.length > 0
        ? { dismissedReferences: [...record.dismissedReferences] }
        : {}),
      cache: record.cache ?? null,
      model: record.model ?? null,
      pinnedAt: record.pinnedAt ?? null,
      archivedAt: record.archivedAt ?? null,
      acpSessionId: record.acpSessionId || null,
      plan: live ? planProgress(live.thread) : null,
      turnStartedAt:
        live && !(status === 'running' && live.thread.session.waitingBackground === true)
          ? (live.thread.session.turnStartedAt ?? null)
          : null,
      activity:
        live &&
        !(status === 'running' && live.thread.session.waitingBackground === true) &&
        (status === 'running' || status === 'awaiting_permission')
          ? live.activity.current(live.thread)
          : null,
      phase: live && status === 'running' ? turnPhase(live.thread).phase : null,
      lastTurn: record.lastTurn ?? null,
      stillRunning: live ? this.stillRunning(live) : null,
      ...(this.workPending(record, status) ? { workPending: true as const } : {}),
      ...(record.interrupted ? { interrupted: { ...record.interrupted } } : {}),
      ...(record.origin === 'bot_main' && !this.isNonEmptyBotMain(record)
        ? { empty: true as const }
        : {}),
      ...(record.worktree ? { worktree: this.worktreeSummary(record.worktree) } : {}),
      ...(record.agentWorktree ? { agentWorktree: { ...record.agentWorktree } } : {}),
      ...(live?.prepared
        ? {
            prepared: {
              config: session?.config ?? [],
              commands: session?.commands ?? [],
              notices: live.prepared.notices,
              openedAt: live.prepared.openedAt,
            },
          }
        : {}),
    }
  }

  list(projectPath?: string): SessionSummary[] {
    const ids = new Set<string>([...this.records.keys(), ...this.live.keys()])
    const key = projectPath === undefined ? null : pathKey(projectPath, this.deps.platform)
    const out: SessionSummary[] = []
    for (const id of ids) {
      // A prepared session is its window's alone until its first message.
      if (this.live.get(id)?.prepared) continue
      const summary = this.summary(id)
      // A routine's runs are listed under their routine, a task's steps under their task.
      if (summary.origin === 'routine' || summary.origin === 'task') continue
      if (key === null || pathKey(summary.projectPath, this.deps.platform) === key)
        out.push(summary)
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /**
   * Unarchived non-prepared session summaries that can contribute to the host live-activity
   * snapshot (live sessions, sessions with waiting suggestion cards, or sessions active within the
   * 30-minute activity window). Avoids rebuilding summaries and git PR lookups for old history.
   */
  activitySummaries(now: number): SessionSummary[] {
    const cutoff = now - 30 * 60_000
    const seen = new Set<string>()
    const out: SessionSummary[] = []
    for (const [id, live] of this.live) {
      if (live.prepared || live.record.archivedAt !== undefined) continue
      if (!this.isListedOrigin(live.record.origin)) continue
      seen.add(id)
      out.push(this.summary(id))
    }
    for (const [id, record] of this.records) {
      if (seen.has(id) || record.archivedAt !== undefined) continue
      if (!this.isListedOrigin(record.origin)) continue
      const waiting = (this.deps.cards?.waiting(id) ?? 0) > 0
      const recentTurn = record.lastTurn !== undefined && record.lastTurn.endedAt >= cutoff
      if (!waiting && !recentTurn && record.updatedAt < cutoff) continue
      out.push(this.summary(id))
    }
    return out
  }

  /**
   * 按修订号增量拉取公开会话列表（包含归档会话与子 Agent，排除 routine / task / prepared）。
   * 当 `since <= 0`、`since > listRev`（主机重启或游标异常）或落后于删除墓碑窗口时自动回退全量。
   */
  listDelta(since: number, projectPath?: string): SessionListDelta {
    if (since <= 0 || since > this.listRev || since < this.tombstoneFloorRev) {
      return {
        revision: this.listRev,
        full: true,
        changed: this.list(projectPath),
        removed: [],
      }
    }
    const key = projectPath === undefined ? null : pathKey(projectPath, this.deps.platform)
    const ids = new Set<string>([...this.records.keys(), ...this.live.keys()])
    const changed: SessionSummary[] = []
    for (const id of ids) {
      if (this.live.get(id)?.prepared) continue
      const rev = this.summaryRevs.get(id)
      // 仅返回修订号严格大于 since 的会话；未登记 rev 的公开会话保守按已变更处理。
      if (rev !== undefined && rev <= since) continue
      const summary = this.summary(id)
      if (!this.isListedOrigin(summary.origin)) continue
      if (key === null || pathKey(summary.projectPath, this.deps.platform) === key) {
        changed.push(summary)
      }
    }
    changed.sort((a, b) => b.updatedAt - a.updatedAt)
    const removed: string[] = []
    for (const item of this.removedLog) {
      if (item.rev <= since) continue
      if (key === null || item.projectKey === null || item.projectKey === key) {
        removed.push(item.id)
      }
    }
    return {
      revision: this.listRev,
      full: false,
      changed,
      removed,
    }
  }

  /** 是否属于公开会话列表的来源（routine 与 task 在各自独立列表下展示）。 */
  private isListedOrigin(origin: SessionSummary['origin'] | undefined): boolean {
    return origin !== 'routine' && origin !== 'task'
  }

  /** 记录公开会话摘要变更的修订号；若此前有同 ID 墓碑（如回滚恢复）一并移除。 */
  private recordSummaryRevision(summary: SessionSummary): number | undefined {
    if (!this.isListedOrigin(summary.origin)) return undefined
    const rev = ++this.listRev
    this.summaryRevs.set(summary.id, rev)
    const tombAt = this.removedLog.findIndex((item) => item.id === summary.id)
    if (tombAt >= 0) this.removedLog.splice(tombAt, 1)
    return rev
  }

  /** 记录公开会话删除墓碑，并在超过上限时滑动推进 `tombstoneFloorRev`。 */
  private recordRemovalRevision(sessionId: string, projectKey: string | null): number {
    const rev = ++this.listRev
    this.summaryRevs.delete(sessionId)
    const existing = this.removedLog.findIndex((item) => item.id === sessionId)
    if (existing >= 0) this.removedLog.splice(existing, 1)
    this.removedLog.push({ id: sessionId, rev, projectKey })
    const limit = Math.max(0, this.deps.listTombstoneLimit ?? SESSION_LIST_TOMBSTONE_LIMIT)
    while (this.removedLog.length > limit) {
      const dropped = this.removedLog.shift()!
      if (dropped.rev > this.tombstoneFloorRev) this.tombstoneFloorRev = dropped.rev
    }
    return rev
  }

  /**
   * The folders sessions work in outside the projects, live or indexed: scratch folders and
   * worktrees, so files, git and terminals may open there.
   */
  sessionFolders(): string[] {
    const { platform } = this.deps
    const folders = new Map<string, string>()
    const records = [
      ...this.records.values(),
      ...[...this.live.values()].filter((l) => !l.prepared).map((l) => l.record),
    ]
    for (const record of records) {
      const { projectPath, worktree } = record
      // Include every existing session's working directory (scratch folders as well as secondary
      // source folders that may have been removed from a project) so existing sessions stay usable.
      if (projectPath) folders.set(pathKey(projectPath, platform), projectPath)
      if (worktree && worktree.path !== '' && worktree.removed === undefined) {
        folders.set(pathKey(worktree.path, platform), worktree.path)
        if (worktree.cwd) folders.set(pathKey(worktree.cwd, platform), worktree.cwd)
        for (const repo of worktree.repositories ?? []) {
          folders.set(pathKey(repo.path, platform), repo.path)
        }
      }
    }
    return [...folders.values()]
  }

  /** Whether a canonical folder is the working directory of any indexed or live session. */
  isSessionProjectPath(canonical: string): boolean {
    const key = pathKey(canonical, this.deps.platform)
    for (const record of this.allRecords()) {
      if (record.projectPath && pathKey(record.projectPath, this.deps.platform) === key) {
        return true
      }
    }
    return false
  }

  /**
   * Collects the owning project's existing directories as a multi-directory snapshot for a new
   * local session. Returns undefined for scratch or single-directory projects.
   */
  private async sessionFoldersOf(
    projectPath: string,
    projectOwner?: string,
  ): Promise<string[] | undefined> {
    if (this.deps.scratch.contains(projectPath)) return undefined
    const { projects, platform } = this.deps
    const ownerPath = projectOwner ?? projectPath
    const project =
      (typeof projects.findPrimary === 'function' ? projects.findPrimary(ownerPath) : undefined) ??
      (typeof projects.find === 'function' ? projects.find(projectPath) : undefined)
    if (!project) return undefined
    let candidates: string[]
    if (typeof projects.repositoriesOf === 'function') {
      const repos = await projects.repositoriesOf(project)
      candidates = repos.filter((repo) => !repo.missing).map((repo) => repo.path)
    } else if (typeof projects.foldersOf === 'function') {
      candidates = projects.foldersOf(project)
    } else {
      candidates = [project.path, ...(project.folders ?? [])]
    }
    const workspace = resolveSessionWorkspace({
      cwd: projectPath,
      folders: candidates,
      platform,
    })
    return workspace.folders.length > 1 ? workspace.folders : undefined
  }

  /**
   * Additional workspace roots passed to turn-undo for `record`: all session-authorized roots
   * outside `cwd`, plus nested project repositories under `cwd` for per-repo attribution.
   * Single-repository worktrees stay isolated to their own root (`[]`), while task-folder
   * worktrees expose only their linked repository worktrees without inheriting shared project roots.
   */
  private async turnUndoAdditionalRoots(record: SessionRecord): Promise<string[]> {
    const { platform, projects, scratch } = this.deps
    const workspace = sessionWorkspace(record, platform)
    const roots: string[] = []
    const seen = new Set<string>([pathKey(workspace.cwd, platform)])
    const add = (folder: string): void => {
      if (!folder) return
      const key = pathKey(folder, platform)
      if (seen.has(key)) return
      seen.add(key)
      roots.push(folder)
    }
    for (const folder of workspace.folders) add(folder)
    if (record.worktree) return roots
    if (!scratch.contains(record.projectPath)) {
      const ownerPath = record.projectOwner ?? record.projectPath
      const project =
        (typeof projects.findPrimary === 'function'
          ? projects.findPrimary(ownerPath)
          : undefined) ??
        (typeof projects.find === 'function' ? projects.find(record.projectPath) : undefined)
      if (project && typeof projects.repositoriesOf === 'function') {
        const repos = await projects.repositoriesOf(project).catch(() => [])
        for (const repo of repos) {
          // Only include sub-repositories nested inside cwd automatically; external roots come
          // strictly from the session's captured `folders` snapshot.
          if (!repo.missing && isInside(repo.path, workspace.cwd, platform)) {
            add(repo.path)
          }
        }
      }
    }
    return roots
  }

  /** Whether the agent for `record` supports `additionalDirectories` at runtime. */
  private supportsAdditionalDirectories(
    record: Pick<SessionRecord, 'agentId'>,
    runtime: AgentRuntime | null | undefined,
  ): boolean {
    const resolved = resolveHarnessCapabilities(record.agentId, runtime?.init.capabilities ?? null)
    return resolved.find((item) => item.id === 'additionalDirectories')?.status === 'supported'
  }

  /** Multi-directory workspace prompt block for `record`, or null for single-folder sessions. */
  private workspacePromptFor(
    record: Pick<SessionRecord, 'agentId' | 'projectPath' | 'folders' | 'worktree'>,
    runtime: AgentRuntime | null | undefined,
    workspace: SessionWorkspace = sessionWorkspace(record, this.deps.platform),
  ): string | null {
    return workspacePromptBlock({
      cwd: workspace.cwd,
      folders: workspace.folders,
      extraRoots: workspace.extraRoots,
      supportsAdditionalDirectories: this.supportsAdditionalDirectories(record, runtime),
      platform: this.deps.platform,
    })
  }

  /** Primary path of the project that owns `projectPath` when it is an additional source folder. */
  private projectOwnerOf(projectPath: string): string | undefined {
    if (this.deps.scratch.contains(projectPath)) return undefined
    const { projects, platform } = this.deps
    const project =
      typeof projects.find === 'function'
        ? projects.find(projectPath)
        : projects
            .list()
            .find(
              (item) =>
                samePath(item.path, projectPath, platform) ||
                (item.folders?.some((folder) => samePath(folder, projectPath, platform)) ?? false),
            )
    if (!project || samePath(project.path, projectPath, platform)) return undefined
    return project.path
  }

  /** The project of the session worktree at `folder`, or null when no session works there. */
  worktreeProject(folder: string): string | null {
    const { platform } = this.deps
    const key = pathKey(folder, platform)
    for (const { projectPath, worktree } of this.allRecords()) {
      if (!worktree || worktree.path === '') continue
      if (pathKey(worktree.path, platform) === key) return projectPath
      if (worktree.cwd && pathKey(worktree.cwd, platform) === key) return projectPath
      if (worktree.repositories && worktree.repositories.length > 0) {
        if (isInside(folder, worktree.path, platform)) return projectPath
        if (
          worktree.repositories.some(
            (repo) => pathKey(repo.path, platform) === key || isInside(folder, repo.path, platform),
          )
        ) {
          return projectPath
        }
      }
    }
    return null
  }

  /** Finds a session's active task-folder worktree containing `canonical`, or null. */
  worktreeByFolder(canonical: string): { record: SessionRecord; worktree: WorktreeRecord } | null {
    const { platform } = this.deps
    const key = pathKey(canonical, platform)
    for (const record of this.allRecords()) {
      const { worktree } = record
      if (!worktree || worktree.path === '' || worktree.removed !== undefined) continue
      if (!worktree.repositories || worktree.repositories.length === 0) continue
      if (
        pathKey(worktree.path, platform) === key ||
        (worktree.cwd !== undefined && pathKey(worktree.cwd, platform) === key) ||
        worktree.repositories.some((repo) => pathKey(repo.path, platform) === key) ||
        isInside(canonical, worktree.path, platform)
      ) {
        return { record, worktree }
      }
    }
    return null
  }

  /** Whether a canonical folder is a worktree a session record names. */
  isSessionWorktree(canonical: string): boolean {
    for (const record of this.allRecords()) {
      if (isWorktreeFolderAllowed(record, canonical, this.deps.platform)) return true
    }
    return false
  }

  private allRecords(): SessionRecord[] {
    return [...this.records.values(), ...[...this.live.values()].map((l) => l.record)]
  }

  /** The folder a session works in, for the tools that read its files; null when unknown. */
  sessionFolder(sessionId: string): string | null {
    const record = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    return record ? workDir(record) : null
  }

  /** Sends the summary to every port if it changed, after the session's pending patches. */
  private touch(sessionId: string): void {
    if (!this.has(sessionId)) return
    const summary = this.summary(sessionId)
    const live = this.live.get(sessionId)
    if (live) live.stillShown = JSON.stringify(summary.stillRunning ?? null)
    const json = JSON.stringify(summary)
    if (this.lastSummaries.get(sessionId) !== json) {
      if (live) this.flushPatches(live)
      this.lastSummaries.set(sessionId, json)
      this.updateBusy()
      if (live?.prepared) {
        this.deps.events.summary(summary, [live.prepared.portId])
      } else {
        const rev = this.recordSummaryRevision(summary)
        this.deps.events.summary(summary, undefined, rev)
      }
    }
    this.propagateBusy(sessionId)
  }

  /**
   * Whether a Bot's session waits, between its turns, on work it started: its subagents, the
   * sessions it started and theirs, and reports on their way to it. Its work is done only once
   * none is left.
   */
  private workPending(record: SessionRecord, status: SessionStatus): boolean {
    if (!record.bot || record.origin === 'subagent') return false
    if (status !== 'ready' && status !== 'closed') return false
    return this.familyBusy(record.id, false)
  }

  /** Whether a session or anything under it still works; `ownTurn` counts its own turn too. */
  private familyBusy(sessionId: string, ownTurn: boolean): boolean {
    const own = this.live.get(sessionId)
    if (own && this.workOpen(own, ownTurn)) return true
    if ((this.reportsOwed.get(sessionId) ?? 0) > 0) return true
    for (const record of this.cascadeDescendants(sessionId)) {
      // A subagent counts through its parent's report, which knows when one ended unseen.
      if (record.origin === 'subagent') continue
      if ((this.reportsOwed.get(record.id) ?? 0) > 0) return true
      const live = this.live.get(record.id)
      if (live && this.workOpen(live, true)) return true
    }
    return false
  }

  private workOpen(live: Live, ownTurn: boolean): boolean {
    if (ownTurn && (isWorkingSessionStatus(live.thread.session.status) || live.turn)) return true
    if (live.pendingInterSession.length > 0) return true
    return this.workingSubagents(live).length > 0
  }

  /** Whether the session or one it was started from belongs to a Bot. */
  private underBot(sessionId: string): boolean {
    const seen = new Set<string>()
    let id: string | null | undefined = sessionId
    while (id && !seen.has(id)) {
      seen.add(id)
      const record: SessionRecord | undefined = this.live.get(id)?.record ?? this.records.get(id)
      if (!record) return false
      if (record.bot) return true
      id = record.startedBy ?? record.parentId
    }
    return false
  }

  /** Touches the starter or parent of a started session once it starts or stops counting as work. */
  private propagateBusy(sessionId: string): void {
    const record = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    if (!record || record.origin === 'subagent') return
    const upId = record.startedBy ?? record.parentId
    if (!upId || !this.underBot(upId)) return
    const busy = this.familyBusy(sessionId, true)
    if (this.busyShown.get(sessionId) === busy) return
    this.busyShown.set(sessionId, busy)
    this.touch(upId)
  }

  private updateBadge(): void {
    let count = 0
    const waiting: Record<string, string[]> = {}
    const now = this.now()
    for (const live of this.live.values()) {
      // Bot work session requests are handled by the owning Bot or escalated into its main chat.
      if (live.record.origin === 'bot_work') continue
      count += waitingCount(live)
      const ids = waitingIds(live)
      if (ids.length > 0) waiting[live.id] = ids
      stampWaiting(live, ids, now)
    }
    // One request can end as another starts, which leaves the count as it was.
    const json = JSON.stringify(waiting)
    if (json !== this.waitingIds) {
      this.waitingIds = json
      this.deps.events.waiting(waiting)
    }
    if (count === this.badgeCount) return
    this.badgeCount = count
    this.deps.events.badge(count)
  }

  /** A session's status or pending requests show in its summary, so each change passes here. */
  private updateBusy(): void {
    let running = 0
    let waiting = 0
    for (const live of this.live.values()) {
      const { status, waitingBackground } = live.thread.session
      if (status === 'awaiting_permission' || (status === 'running' && !waitingBackground)) {
        running++
      }
      if (live.record.origin !== 'bot_work' && waitingCount(live) > 0) waiting++
    }
    if (running !== this.busyCounts.running || waiting !== this.busyCounts.waiting) {
      this.busyCounts = { running, waiting }
      this.deps.events.busy(this.busyCounts)
    }
    this.syncRunningSnapshot()
  }

  private emit(live: Live, patches: readonly Patch[]): void {
    let plan = false
    let activity = false
    let becameNonEmpty = false
    for (const patch of patches) {
      if (patch.op === 'thread.reset') {
        const keeper = new ReplayKeeper(live.thread)
        live.keeper = keeper.empty ? null : keeper
        live.replayPlanItems = latestPlanWithLinks(live.thread)
      }
      const { keeper } = live
      if (keeper && patch.op === 'entry.add') {
        for (const entry of keeper.before(patch.entry)) {
          const kept = this.applyWithPlanLinks(live, { op: 'entry.add', entry })
          plan ||= kept.changedPlan
        }
      }
      const hadMessages = live.record.hasMessages === true
      const applied = this.applyWithPlanLinks(live, patch)
      if (!applied.applied) continue
      if (!hadMessages && live.record.hasMessages === true) becameNonEmpty = true
      plan ||= applied.changedPlan
      activity = live.activity.follow(live.thread, patch, this.now()) || activity
      if (keeper && patch.op === 'entry.add') {
        for (const entry of keeper.after(patch.entry)) {
          const kept = this.applyWithPlanLinks(live, { op: 'entry.add', entry })
          plan ||= kept.changedPlan
        }
      }
    }
    if (becameNonEmpty && live.saved) this.persist(live)
    this.scheduleFlush(live)
    this.scheduleCheckpoint(live)
    // A replay ends with a summary of its own, which carries the plan it brought back.
    if ((plan || activity || becameNonEmpty) && !live.replaying) this.touch(live.id)
  }

  /** Applies one patch and queues it to send; false for one the thread could not take. */
  private apply(live: Live, patch: Patch): boolean {
    try {
      live.thread = applyPatchInPlace(live.thread, patch)
    } catch (error) {
      if (!(error instanceof UnknownEntryError)) throw error
      // A bug in the mapper, not in the agent: recorded, and the patch is not sent.
      this.deps.diagnostics.log('error', `Session ${live.id}: ${error.message}`)
      return false
    }
    if (patch.op === 'entry.add' && !live.record.hasMessages && isConversationEntry(patch.entry)) {
      live.record.hasMessages = true
    }
    if (
      live.turn &&
      !live.replaying &&
      !live.turn.hadOutput &&
      isTurnOutputPatch(live.thread, patch)
    ) {
      live.turn.hadOutput = true
    }
    this.track(live, patch)
    live.queue.push(patch)
    return true
  }

  /** Applies `patch` while maintaining step-to-child session links on plan entries. */
  private applyWithPlanLinks(live: Live, patch: Patch): { applied: boolean; changedPlan: boolean } {
    const normalized = this.enrichPlanPatch(live, patch)
    if (!this.apply(live, normalized)) return { applied: false, changedPlan: false }
    let changedPlan = changesPlan(live.thread, normalized)
    if (
      normalized.op === 'entry.add' &&
      (normalized.entry.kind === 'subagent' || normalized.entry.kind === 'session_started')
    ) {
      if (this.linkChildToActivePlan(live, normalized.entry.sessionId)) {
        changedPlan = true
      }
    }
    return { applied: true, changedPlan }
  }

  /** Preserves and attaches linked child session ids when a plan entry is added or updated. */
  private enrichPlanPatch(live: Live, patch: Patch): Patch {
    if (patch.op === 'entry.update') {
      const existing = live.thread.byId[patch.id]
      if (existing?.kind === 'plan') {
        const incoming = (patch.changes as Partial<PlanEntry>).items
        if (Array.isArray(incoming)) {
          let merged = mergePlanStepSessions(existing.items, incoming, { mode: 'update' })
          if (live.replayPlanItems) {
            merged = mergePlanStepSessions(live.replayPlanItems, merged, {
              mode: 'new_turn',
              allowedSessionIds: this.knownPlanSessionIds(live.id, live.replayPlanItems),
            })
          }
          return { ...patch, changes: { ...patch.changes, items: merged } }
        }
      }
      return patch
    }

    if (patch.op === 'entry.add' && patch.entry.kind === 'plan') {
      let merged = patch.entry.items
      const previous = latestPlanInThread(live.thread)
      if (previous) {
        merged = mergePlanStepSessions(previous.entry.items, merged, { mode: 'new_turn' })
      }
      if (live.replayPlanItems) {
        merged = mergePlanStepSessions(live.replayPlanItems, merged, {
          mode: 'new_turn',
          allowedSessionIds: this.knownPlanSessionIds(live.id, live.replayPlanItems),
        })
      }
      if (!live.replaying && (!previous || !previous.ownTurn)) {
        const order = live.thread.order
        let turnStart = 0
        for (let i = order.length - 1; i >= 0; i--) {
          const entry = live.thread.byId[order[i]!]
          if (entry?.kind === 'user' && !entry.steered && !entry.from && !entry.approval) {
            turnStart = i + 1
            break
          }
        }
        for (let i = turnStart; i < order.length; i++) {
          const entry = live.thread.byId[order[i]!]
          if (!entry || (entry.kind !== 'subagent' && entry.kind !== 'session_started')) continue
          if (!this.isSessionActiveInHost(entry.sessionId)) continue
          const linked = attachSessionToPlanItems(merged, entry.sessionId, {
            allowPendingFallback: false,
            childText: this.childTextHint(entry.sessionId),
          })
          if (linked) merged = linked
        }
      }
      return merged === patch.entry.items
        ? patch
        : { op: 'entry.add', entry: { ...patch.entry, items: merged } }
    }

    return patch
  }

  /** Attaches a newly spawned child/subagent session to the active step of the session's plan. */
  private linkChildToActivePlan(live: Live, childId: string): boolean {
    const latest = latestPlanInThread(live.thread)
    if (!latest) return false
    if (!latest.ownTurn && !latest.hasActiveStep) return false
    const nextItems = attachSessionToPlanItems(latest.entry.items, childId, {
      allowPendingFallback: latest.ownTurn,
      childText: this.childTextHint(childId),
    })
    if (!nextItems) return false
    return this.apply(live, {
      op: 'entry.update',
      id: latest.entry.id,
      changes: { items: nextItems },
    })
  }

  private childTextHint(childId: string): string | null {
    const childLive = this.live.get(childId)
    const record = childLive?.record ?? this.records.get(childId)
    if (!record) return null
    const title = childLive?.thread.session.title ?? record.title
    const parts = [title, record.description].filter((part): part is string =>
      Boolean(part?.trim()),
    )
    return parts.length > 0 ? parts.join(' ') : null
  }

  private isSessionActiveInHost(childId: string): boolean {
    const childLive = this.live.get(childId)
    if (!childLive) return false
    const { status } = childLive.thread.session
    return status === 'running' || status === 'starting' || status === 'awaiting_permission'
  }

  private knownPlanSessionIds(parentId: string, items: readonly PlanItem[]): ReadonlySet<string> {
    const allowed = new Set<string>()
    for (const item of items) {
      for (const id of item.sessionIds ?? []) {
        if (id !== parentId && (this.live.has(id) || this.records.has(id))) {
          allowed.add(id)
        }
      }
    }
    return allowed
  }

  /**
   * The plan an agent set through the plan tool: the turn's plan entry takes it, as an agent's own
   * todo list would, or a new entry goes in. False for a session that is not in memory.
   */
  planSet(sessionId: string, items: PlanItem[]): boolean {
    const live = this.live.get(sessionId)
    if (!live) return false
    const current = live.scope.planId ? live.thread.byId[live.scope.planId] : undefined
    if (current?.kind === 'plan') {
      this.emit(live, [{ op: 'entry.update', id: current.id, changes: { items } }])
      return true
    }
    const id = this.nextId(live)
    live.scope.planId = id
    this.emit(live, [{ op: 'entry.add', entry: { kind: 'plan', id, items } }])
    return true
  }

  /**
   * A problem report the agent drafted waits in its thread for the user to send. It does not mark
   * the session as waiting: the agent carries on, and nothing is sent until the user answers.
   */
  reportDrafted(sessionId: string, draft: ReportDraft): 'added' | 'none' | 'open' | 'daily' {
    const live = this.live.get(sessionId)
    if (!live) return 'none'
    const now = Date.now()
    const midnight = new Date(now).setHours(0, 0, 0, 0)
    let today = 0
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (entry?.kind !== 'problem_report') continue
      if (entry.outcome === null) return 'open'
      if (entry.at >= midnight) today++
    }
    if (today >= REPORTS_PER_DAY) return 'daily'
    const entry: ProblemReportEntry = {
      kind: 'problem_report',
      id: this.nextId(live),
      ...draft,
      at: now,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    this.emit(live, [{ op: 'entry.add', entry }])
    return 'added'
  }

  /** What became of a drafted problem report, from the window or device that answered it first. */
  async answerReport(
    sessionId: string,
    entryId: string,
    outcome: ProblemReportOutcome,
    device?: FromDevice,
  ): Promise<void> {
    this.recordOf(sessionId)
    const live = await this.revive(sessionId)
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'problem_report') throw notFound(t('session.waiting.report.gone'))
    if (entry.outcome !== null) {
      throw new HostError('not_found', t('session.waiting.report.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    const changes = { outcome, ...(device ? { device } : {}) }
    this.emit(live, [{ op: 'entry.update', id: entryId, changes }])
  }

  /** A write to the artifacts service by the session, or by a subagent of it, goes in its thread. */
  artifactWritten(sessionId: string, write: ArtifactWrite): void {
    const live = this.live.get(sessionId)
    if (!live) return
    this.emit(live, [writePatch(live.thread, write, () => this.nextId(live, 'a'))])
  }

  /** A project memory write the session's agent made goes in its thread, with its Undo. */
  memoryWritten(sessionId: string, write: MemoryWritten): void {
    const live = this.live.get(sessionId)
    if (!live) return
    const entry: MemoryWriteEntry = {
      kind: 'memory',
      id: this.nextId(live),
      layer: write.layer,
      action: write.action,
      memoryId: write.memoryId,
      title: write.title,
      status: 'written',
      undo: write.undo,
      draft: null,
      after: agentEntryBefore(live.thread),
    }
    this.emit(live, [{ op: 'entry.add', entry }])
  }

  /**
   * A global memory write the agent proposed waits in its thread for the user, unless the session
   * is not in memory or enough proposals wait already. It does not mark the session as waiting:
   * the agent carries on meanwhile.
   */
  memoryProposed(sessionId: string, proposal: MemoryProposal): 'added' | 'closed' | 'full' {
    const live = this.live.get(sessionId)
    if (!live) return 'closed'
    let waiting = 0
    for (const item of Object.values(live.thread.byId)) {
      if (item.kind === 'memory' && item.status === 'proposed') waiting++
    }
    if (waiting >= MEMORY_PROPOSALS_WAITING) return 'full'
    const entry: MemoryWriteEntry = {
      kind: 'memory',
      id: this.nextId(live),
      layer: proposal.layer ?? 'global',
      action: proposal.action,
      memoryId: proposal.memoryId,
      title: proposal.title,
      status: 'proposed',
      undo: null,
      draft: proposal.draft,
      after: agentEntryBefore(live.thread),
    }
    this.emit(live, [{ op: 'entry.add', entry }])
    return 'added'
  }

  /**
   * The answer to a proposed global or external-bot memory write, from the window or device that
   * answered first: `remember` writes it in the proposed layer as the session's agent's.
   */
  async answerMemory(
    sessionId: string,
    entryId: string,
    decision: MemoryDecision,
    device?: FromDevice,
  ): Promise<void> {
    const memory = this.deps.memory
    this.recordOf(sessionId)
    const live = await this.revive(sessionId)
    const entry = live.thread.byId[entryId]
    if (
      !memory ||
      entry?.kind !== 'memory' ||
      (entry.layer !== 'global' && entry.layer !== 'bot')
    ) {
      throw notFound(t('session.waiting.memoryProposal.gone'))
    }
    const key = `${sessionId}\n${entryId}`
    const answering = this.memoryAnswers.get(key)
    if (entry.status !== 'proposed' || answering !== undefined) {
      throw new HostError('not_found', t('session.waiting.memoryProposal.answered'), {
        reason: ALREADY_ANSWERED,
        device: answering !== undefined ? answering : (entry.device ?? null),
      })
    }
    const from = device ? { device } : {}
    if (decision === 'skip') {
      this.emit(live, [
        { op: 'entry.update', id: entryId, changes: { status: 'declined', ...from } },
      ])
      return
    }
    this.memoryAnswers.set(key, device ?? null)
    try {
      let scope: MemoryScope
      if (entry.layer === 'bot') {
        const botId = this.botIdOfSession(sessionId)
        if (!botId) throw notFound(t('session.waiting.memoryProposal.gone'))
        scope = { layer: 'bot', botId }
      } else {
        scope = { layer: 'global' }
      }
      const by: MemorySource = { agentId: live.record.agentId, sessionId }
      let memoryId = entry.memoryId
      if (entry.action === 'forget') {
        if (memoryId === null) throw invalidParams(t('session.waiting.memoryProposal.noForget'))
        await memory.remove(scope, memoryId, by)
      } else {
        if (entry.draft === null) throw invalidParams(t('session.waiting.memoryProposal.noDraft'))
        const id = entry.action === 'update' ? memoryId : null
        memoryId = (await memory.save(scope, id, entry.draft, by)).entry.id
      }
      const changes = { status: 'accepted' as const, memoryId, ...from }
      this.emit(live, [{ op: 'entry.update', id: entryId, changes }])
    } finally {
      this.memoryAnswers.delete(key)
    }
  }

  /** Takes an agent's project memory write back, while the entry is as that write left it. */
  async undoMemory(sessionId: string, entryId: string): Promise<void> {
    const memory = this.deps.memory
    this.recordOf(sessionId)
    const live = await this.revive(sessionId)
    const entry = live.thread.byId[entryId]
    if (!memory || entry?.kind !== 'memory' || entry.status !== 'written' || entry.undo === null) {
      throw notFound(t('session.waiting.memoryUndo.gone'))
    }
    const key = `${sessionId}\n${entryId}`
    if (this.memoryAnswers.has(key)) throw notFound(t('session.waiting.memoryUndo.busy'))
    this.memoryAnswers.set(key, null)
    let result: 'undone' | 'changed' | 'gone'
    try {
      result = await memory.undo(entry.undo)
    } finally {
      this.memoryAnswers.delete(key)
    }
    if (result === 'undone') {
      this.emit(live, [
        { op: 'entry.update', id: entryId, changes: { status: 'undone', undo: null } },
      ])
      return
    }
    if (result === 'changed') {
      throw new HostError('conflict', t('session.waiting.memoryUndo.changed'), {
        reason: 'memory_changed',
      })
    }
    // Its record is gone for good, so the thread offers Undo no more.
    this.emit(live, [{ op: 'entry.update', id: entryId, changes: { undo: null } }])
    throw new HostError('not_found', t('session.waiting.memoryUndo.undone'), {
      reason: 'memory_gone',
    })
  }

  /** Resolves and validates the completed tool entries belonging to a single turn. */
  private resolveTurnToolEntries(
    live: Live,
    toolIds: readonly string[],
  ): { entries: ToolEntry[]; undoableEntryIds: string[]; alreadyUndone: boolean } {
    const uniqueIds = [...new Set(toolIds)]
    const positioned: { index: number; entry: ToolEntry }[] = []
    for (const id of uniqueIds) {
      const index = live.thread.order.indexOf(id)
      const entry = index >= 0 ? live.thread.byId[id] : undefined
      if (!entry || entry.kind !== 'tool') {
        throw notFound(t('turnUndo.noEntries'))
      }
      positioned.push({ index, entry })
    }
    positioned.sort((a, b) => a.index - b.index)

    if (positioned.length > 1) {
      const firstIndex = positioned[0]!.index
      const lastIndex = positioned[positioned.length - 1]!.index
      for (let i = firstIndex + 1; i < lastIndex; i++) {
        const between = live.thread.byId[live.thread.order[i]!]
        if (between?.kind === 'user' && !between.steered) {
          throw invalidParams(t('turnUndo.crossTurn'))
        }
      }
    }

    const entries = positioned.map(({ entry }) => entry)
    const diffTools = entries.filter(
      (entry) =>
        entry.status === 'completed' &&
        (entry.content.some((item) => item.type === 'diff') ||
          entry.toolKind === 'delete' ||
          entry.toolKind === 'move'),
    )
    const undoableEntryIds = diffTools.map((entry) => entry.id)
    const alreadyUndone = diffTools.length > 0 && diffTools.every((entry) => entry.undone === true)
    return { entries, undoableEntryIds, alreadyUndone }
  }

  private assertReadyForTurnUndo(sessionId: string): { workDir: string } {
    const record = this.recordOf(sessionId)
    if (this.isArchived(record)) {
      throw new HostError('restricted', t('turnUndo.archived'))
    }
    const workDir = this.workFolder(sessionId)
    if (!workDir) {
      throw notFound(t('turnUndo.noWorkspace'))
    }
    return { workDir }
  }

  private assertIdleForTurnUndo(live: Live): void {
    const { status } = live.thread.session
    if (
      live.turn !== null ||
      status === 'running' ||
      status === 'awaiting_permission' ||
      status === 'starting'
    ) {
      throw busyError(status)
    }
  }

  /** Previews reversing one turn's file edits against current disk files without writing anything. */
  async previewUndoTurn(sessionId: string, toolIds: string[]): Promise<TurnUndoPreview> {
    const { workDir } = this.assertReadyForTurnUndo(sessionId)
    const live = await this.revive(sessionId)
    this.assertIdleForTurnUndo(live)
    const { entries, alreadyUndone } = this.resolveTurnToolEntries(live, toolIds)
    const additionalRoots = await this.turnUndoAdditionalRoots(live.record)
    try {
      return await previewTurnUndo({
        workRoot: workDir,
        ...(additionalRoots.length > 0 ? { additionalRoots } : {}),
        entries,
        platform: this.deps.platform,
        alreadyUndone,
      })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw notFound(t('turnUndo.noWorkspace'))
      }
      throw error
    }
  }

  /**
   * Re-verifies current disk files against `expectedDigests` and applies one turn's reverse edits
   * all-or-nothing, marking its tool entries undone only after disk writes succeed.
   */
  async undoTurn(
    sessionId: string,
    toolIds: string[],
    expectedDigests: TurnUndoFileDigest[],
  ): Promise<{ result: TurnUndoResult; workDir: string }> {
    const { workDir } = this.assertReadyForTurnUndo(sessionId)
    if (this.turnUndos.has(sessionId)) {
      throw new HostError('busy', t('turnUndo.busy'))
    }
    this.turnUndos.add(sessionId)
    try {
      const live = await this.revive(sessionId)
      this.assertIdleForTurnUndo(live)
      const { entries, undoableEntryIds, alreadyUndone } = this.resolveTurnToolEntries(
        live,
        toolIds,
      )
      const additionalRoots = await this.turnUndoAdditionalRoots(live.record)
      let result: TurnUndoResult
      try {
        result = await applyTurnUndo({
          workRoot: workDir,
          ...(additionalRoots.length > 0 ? { additionalRoots } : {}),
          entries,
          expectedDigests,
          platform: this.deps.platform,
          alreadyUndone,
        })
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          throw notFound(t('turnUndo.noWorkspace'))
        }
        throw error
      }
      if (result.status === 'applied' && undoableEntryIds.length > 0) {
        this.emit(
          live,
          undoableEntryIds.map((id): Patch => ({
            op: 'entry.update',
            id,
            changes: { undone: true },
          })),
        )
        this.checkpoint(live)
      }
      return { result, workDir }
    } finally {
      this.turnUndos.delete(sessionId)
    }
  }

  /**
   * An agent's page wants to open a new origin, which waits for the user in the session's thread
   * and marks the session as waiting, as a permission request does.
   */
  browserOriginAsked(sessionId: string, requestId: number, origin: string, owner = ''): void {
    const live = this.live.get(sessionId)
    const key = originKey(owner, requestId)
    if (!live || this.originRequests.has(key)) return
    const entry: BrowserOriginEntry = {
      kind: 'browser_origin',
      id: this.nextId(live),
      requestId,
      origin,
      decision: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(key, entry.id)
    this.originRequests.set(key, { sessionId, entryId: entry.id, owner, requestId, answer: null })
    this.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.update(live, { status: 'awaiting_permission' })
    this.touch(live.id)
    this.updateBadge()
    this.deps.events.attention(
      live.id,
      'permission',
      this.titleOf(live),
      t('attention.browserOrigin', { site: originLabel(origin) }),
      { id: entry.id },
    )
  }

  /**
   * The wait ended, so the thread's card takes the answer and the session waits no longer. It is
   * labelled with the device whose answer it is: the one that answered the card first, or the
   * desktop app whose own pane answered, `ownerDevice`.
   */
  browserOriginSettled(
    requestId: number,
    decision: BrowserOriginAnswer,
    owner = '',
    ownerDevice?: FromDevice,
  ): void {
    const key = originKey(owner, requestId)
    const waiting = this.originRequests.get(key)
    if (!waiting) return
    this.originRequests.delete(key)
    const live = this.live.get(waiting.sessionId)
    if (!live) return
    live.origins.delete(key)
    const device =
      decision === 'timeout'
        ? null
        : waiting.answer?.decision === decision
          ? waiting.answer.device
          : (ownerDevice ?? null)
    if (decision !== 'timeout') {
      live.originsAnswered.set(waiting.entryId, device)
      if (live.originsAnswered.size > ANSWERS_KEPT) {
        live.originsAnswered.delete(live.originsAnswered.keys().next().value!)
      }
    }
    const entry = live.thread.byId[waiting.entryId]
    if (entry?.kind === 'browser_origin') {
      this.emit(live, [
        {
          op: 'entry.update',
          id: waiting.entryId,
          changes: { decision, ...(device ? { device } : {}) },
        },
      ])
    }
    this.stopWaiting(live)
    this.touch(live.id)
    this.updateBadge()
  }

  /**
   * An agent wants a mobile device for the first time in this session: a card in the thread that
   * waits for the user, as a new site does, and settles with their answer or `timeout`.
   */
  deviceAccessAsked(
    sessionId: string,
    deviceId: string,
    deviceName: string,
    waitMs: number,
  ): Promise<DeviceAccessAnswer> {
    const live = this.live.get(sessionId)
    if (!live) return Promise.resolve('timeout')
    const entry: DeviceAccessEntry = {
      kind: 'device_access',
      id: this.nextId(live),
      deviceId,
      deviceName,
      decision: null,
      expiresAt: Date.now() + waitMs,
      after: agentEntryBefore(live.thread),
    }
    const key = `device:${entry.id}`
    live.origins.set(key, entry.id)
    this.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.update(live, { status: 'awaiting_permission' })
    this.touch(live.id)
    this.updateBadge()
    this.deps.events.attention(
      live.id,
      'permission',
      this.titleOf(live),
      t('attention.deviceAccess', { device: deviceName }),
      { id: entry.id },
    )
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => this.settleDeviceAccess(sessionId, entry.id, 'timeout'),
        waitMs,
      )
      this.deviceWaits.set(entry.id, (answer) => {
        clearTimeout(timer)
        resolve(answer)
      })
    })
  }

  /**
   * An agent wants a terminal the user opened in its session: a card in the thread that waits for
   * the user, as a device's first use does, and settles with their answer or `timeout`.
   */
  surfaceAccessAsked(
    sessionId: string,
    target: { surface: 'terminal' | 'browser'; id: string; name: string },
    ask: { readOnly: boolean; rename?: string; passwords?: boolean },
    waitMs: number,
  ): Promise<SurfaceAccessAnswer> {
    const live = this.live.get(sessionId)
    if (!live) return Promise.resolve('timeout')
    const entry: SurfaceAccessEntry = {
      kind: 'surface_access',
      id: this.nextId(live),
      surface: target.surface,
      targetId: target.id,
      targetName: target.name,
      ...(ask.readOnly ? { readOnly: true as const } : {}),
      ...(ask.passwords ? { passwords: true as const } : {}),
      ...(ask.rename !== undefined ? { rename: ask.rename } : {}),
      decision: null,
      expiresAt: Date.now() + waitMs,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`surface:${entry.id}`, entry.id)
    this.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.update(live, { status: 'awaiting_permission' })
    this.touch(live.id)
    this.updateBadge()
    this.deps.events.attention(
      live.id,
      'permission',
      this.titleOf(live),
      target.surface === 'browser'
        ? t('attention.tabAccess', { tab: target.name })
        : ask.rename !== undefined
          ? t('attention.terminalRename', { terminal: target.name, name: ask.rename })
          : t('attention.terminalAccess', { terminal: target.name }),
      { id: entry.id },
    )
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => this.settleSurfaceAccess(sessionId, entry.id, 'timeout'),
        waitMs,
      )
      this.surfaceWaits.set(entry.id, (answer) => {
        clearTimeout(timer)
        resolve(answer)
      })
    })
  }

  /** A window's or a device's answer to a terminal card; the first one counts. */
  answerSurfaceAccess(
    sessionId: string,
    entryId: string,
    decision: SurfaceAccessDecision,
    device?: FromDevice,
  ): void {
    this.recordOf(sessionId)
    const live = this.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'surface_access')
      throw notFound(t('session.waiting.terminal.gone'))
    if (entry.decision !== null || !this.surfaceWaits.has(entryId)) {
      throw new HostError('not_found', t('session.waiting.terminal.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    this.settleSurfaceAccess(sessionId, entryId, decision, device)
  }

  /** Marks the cards that allowed the agent a terminal as taken back. */
  surfaceAccessRevoked(sessionId: string, targetId: string): void {
    this.recordOf(sessionId)
    const live = this.live.get(sessionId)
    if (!live) return
    const patches = threadEntries(live.thread)
      .filter(
        (entry) =>
          entry.kind === 'surface_access' &&
          entry.targetId === targetId &&
          entry.decision === 'allow' &&
          !entry.revoked,
      )
      .map((entry) => ({
        op: 'entry.update' as const,
        id: entry.id,
        changes: { revoked: true as const },
      }))
    if (patches.length > 0) this.emit(live, patches)
  }

  /** Full access let the agent use a terminal the user opened without asking: the thread says so. */
  surfaceUsed(sessionId: string, surface: ControlSurface, name: string): void {
    this.controlNote(sessionId, surface, { event: 'used', name })
  }

  private settleSurfaceAccess(
    sessionId: string,
    entryId: string,
    decision: SurfaceAccessAnswer,
    device?: FromDevice,
  ): void {
    const resolve = this.surfaceWaits.get(entryId)
    this.surfaceWaits.delete(entryId)
    const live = this.live.get(sessionId)
    if (live) {
      live.origins.delete(`surface:${entryId}`)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'surface_access' && entry.decision === null) {
        this.emit(live, [
          { op: 'entry.update', id: entryId, changes: { decision, ...(device ? { device } : {}) } },
        ])
      }
      this.stopWaiting(live)
      this.touch(live.id)
      this.updateBadge()
    }
    resolve?.(decision)
  }

  /** A window's or a device's answer to a device card; the first one counts. */
  answerDeviceAccess(
    sessionId: string,
    entryId: string,
    decision: DeviceAccessDecision,
    device?: FromDevice,
  ): void {
    this.recordOf(sessionId)
    const live = this.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'device_access') throw notFound(t('session.waiting.device.gone'))
    if (entry.decision !== null || !this.deviceWaits.has(entryId)) {
      throw new HostError('not_found', t('session.waiting.device.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    this.settleDeviceAccess(sessionId, entryId, decision, device)
  }

  /** Marks the session's allow for a device as taken back on the cards that gave it. */
  deviceAccessRevoked(sessionId: string, deviceId: string): void {
    this.recordOf(sessionId)
    const live = this.live.get(sessionId)
    if (!live) return
    const patches = threadEntries(live.thread)
      .filter(
        (entry) =>
          entry.kind === 'device_access' &&
          entry.deviceId === deviceId &&
          entry.decision === 'session' &&
          !entry.revoked,
      )
      .map((entry) => ({
        op: 'entry.update' as const,
        id: entry.id,
        changes: { revoked: true as const },
      }))
    if (patches.length > 0) this.emit(live, patches)
  }

  private settleDeviceAccess(
    sessionId: string,
    entryId: string,
    decision: DeviceAccessAnswer,
    device?: FromDevice,
  ): void {
    const resolve = this.deviceWaits.get(entryId)
    this.deviceWaits.delete(entryId)
    const live = this.live.get(sessionId)
    if (live) {
      live.origins.delete(`device:${entryId}`)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'device_access' && entry.decision === null) {
        this.emit(live, [
          { op: 'entry.update', id: entryId, changes: { decision, ...(device ? { device } : {}) } },
        ])
      }
      this.stopWaiting(live)
      this.touch(live.id)
      this.updateBadge()
    }
    resolve?.(decision)
  }

  /**
   * An agent wants to publish to the Kettu Marketplace, or to unlist a listing: a card in the
   * thread that waits for the user as a device's first use does, and settles with their answer,
   * `expired` after `waitMs`, or `ended` when the session closes. The turn's end leaves it waiting.
   */
  marketAsked(
    sessionId: string,
    ask: MarketAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<MarketAnswer> } | null {
    const live = this.live.get(sessionId)
    if (!live) return null
    const entry: MarketPublishEntry = {
      kind: 'market_publish',
      id: this.nextId(live),
      ...ask,
      expiresAt: Date.now() + waitMs,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`market:${entry.id}`, entry.id)
    this.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.update(live, { status: 'awaiting_permission' })
    this.touch(live.id)
    this.updateBadge()
    this.deps.events.attention(
      live.id,
      'permission',
      this.titleOf(live),
      t(ask.action === 'unlist' ? 'attention.marketUnlist' : 'attention.marketPublish', {
        name: ask.item.name,
      }),
      { id: entry.id },
    )
    const answer = new Promise<MarketAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleMarket(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.marketWaits.set(entry.id, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  /**
   * A window's or a device's answer to a Marketplace card; the first one counts. Publish on a first
   * publish sets the publisher name before anything else, and a name the service refuses keeps the
   * card waiting with the reason.
   */
  async answerMarket(
    sessionId: string,
    entryId: string,
    given: {
      decision: 'confirm' | 'later'
      visibility?: PublishVisibility
      notes?: string
      handle?: string
    },
    setPublisher: (handle: string) => Promise<void>,
    device?: FromDevice,
  ): Promise<void> {
    this.recordOf(sessionId)
    const live = this.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'market_publish') throw notFound(t('session.waiting.market.gone'))
    const answered = (): HostError =>
      new HostError('not_found', t('session.waiting.market.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    if (
      entry.outcome !== null ||
      !this.marketWaits.has(entryId) ||
      this.marketAnswering.has(entryId)
    )
      throw answered()
    if (given.decision === 'confirm' && entry.action === 'publish' && entry.publisher) {
      if (!given.handle) throw invalidParams(t('session.publisherName'))
      this.marketAnswering.add(entryId)
      try {
        await setPublisher(given.handle)
      } finally {
        this.marketAnswering.delete(entryId)
      }
      if (!this.marketWaits.has(entryId)) throw answered()
    }
    const notes = given.notes === undefined ? entry.notes : given.notes.trim() || null
    this.settleMarket(
      sessionId,
      entryId,
      given.decision === 'later'
        ? { decision: 'later' }
        : { decision: 'confirm', visibility: given.visibility ?? null, notes },
      device,
    )
  }

  /** What became of a card the user answered: published, unlisted or refused. */
  marketSettled(sessionId: string, entryId: string, outcome: MarketPublishOutcome): void {
    const live = this.live.get(sessionId)
    if (live?.thread.byId[entryId]?.kind !== 'market_publish') return
    this.emit(live, [{ op: 'entry.update', id: entryId, changes: { outcome } }])
  }

  private settleMarket(
    sessionId: string,
    entryId: string,
    answer: MarketAnswer,
    device?: FromDevice,
  ): void {
    const resolve = this.marketWaits.get(entryId)
    this.marketWaits.delete(entryId)
    const live = this.live.get(sessionId)
    if (live) {
      live.origins.delete(`market:${entryId}`)
      live.lateCards.delete(entryId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'market_publish' && entry.outcome === null) {
        const outcome: MarketPublishOutcome =
          answer.decision === 'confirm'
            ? { kind: entry.action === 'unlist' ? 'unlisting' : 'publishing' }
            : { kind: answer.decision }
        const changes = {
          outcome,
          ...(answer.decision === 'confirm' ? { notes: answer.notes } : {}),
          ...(answer.decision === 'confirm' && answer.visibility
            ? { visibility: answer.visibility }
            : {}),
          ...(device ? { device } : {}),
        }
        this.emit(live, [{ op: 'entry.update', id: entryId, changes }])
      }
      this.stopWaiting(live)
      this.touch(live.id)
      this.updateBadge()
    }
    resolve?.(answer)
  }

  /**
   * An agent wants to change Kettu's settings: a card in the thread that waits for the user as a
   * permission request does, and settles with their answer, `expired` after `waitMs`, or `ended`
   * with the turn.
   */
  settingsAsked(
    sessionId: string,
    ask: SettingsAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<SettingsAnswer> } | null {
    const live = this.live.get(sessionId)
    if (!live) return null
    const entry: SettingsChangeEntry = {
      kind: 'settings_change',
      id: this.nextId(live),
      items: ask.items,
      asked: true,
      expiresAt: Date.now() + waitMs,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`settings:${entry.id}`, entry.id)
    this.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.update(live, { status: 'awaiting_permission' })
    this.touch(live.id)
    this.updateBadge()
    this.deps.events.attention(
      live.id,
      'permission',
      this.titleOf(live),
      t('attention.settingsChange', { count: ask.items.length }),
      { id: entry.id },
    )
    const answer = new Promise<SettingsAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleSettings(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.settingsWaits.set(entry.id, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  /** A change Full access made without asking: only the line it leaves, with its undo. */
  settingsRecorded(sessionId: string, items: SettingChangeItem[]): string | null {
    const live = this.live.get(sessionId)
    if (!live) return null
    const entry: SettingsChangeEntry = {
      kind: 'settings_change',
      id: this.nextId(live),
      items,
      asked: false,
      expiresAt: null,
      outcome: { kind: 'changed' },
      after: agentEntryBefore(live.thread),
    }
    this.emit(live, [{ op: 'entry.add', entry }])
    return entry.id
  }

  /**
   * A task this session's suggestion card started ended: what it delivered goes at the end of
   * the conversation, which is read back from storage if it is not open, without its agent.
   */
  async taskDelivered(
    sessionId: string,
    delivery: Omit<TaskDeliveryEntry, 'kind' | 'id' | 'after'>,
  ): Promise<void> {
    if (!this.records.has(sessionId)) return
    const live = await this.revive(sessionId)
    const entry: TaskDeliveryEntry = {
      kind: 'task_delivery',
      id: this.nextId(live),
      ...delivery,
      after: agentEntryBefore(live.thread),
    }
    this.emit(live, [{ op: 'entry.add', entry }])
    if (!this.inFront(live.id)) live.unread = true
    this.touch(live.id)
    this.updateBadge()
  }

  /** The delivery of a task in the conversation it started from, for Save and Publish. */
  async taskDelivery(sessionId: string, taskId: string): Promise<TaskDeliveryEntry | null> {
    if (!this.records.has(sessionId)) return null
    const live = await this.revive(sessionId)
    for (let i = live.thread.order.length - 1; i >= 0; i--) {
      const entry = live.thread.byId[live.thread.order[i]!]
      if (entry?.kind === 'task_delivery' && entry.taskId === taskId) return entry
    }
    return null
  }

  /** The user asked the session's agent to publish the workflow a task delivered. */
  taskPublishAsked(sessionId: string, entryId: string): void {
    const live = this.live.get(sessionId)
    if (live?.thread.byId[entryId]?.kind !== 'task_delivery') return
    this.emit(live, [{ op: 'entry.update', id: entryId, changes: { publishAsked: this.now() } }])
  }

  /** A window's or a device's answer to a settings card; the first one counts. */
  answerSettings(
    sessionId: string,
    entryId: string,
    decision: 'change' | 'keep',
    device?: FromDevice,
  ): void {
    this.recordOf(sessionId)
    const live = this.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'settings_change')
      throw notFound(t('session.waiting.settings.gone'))
    if (entry.outcome !== null || !this.settingsWaits.has(entryId)) {
      throw new HostError('not_found', t('session.waiting.settings.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    this.settleSettings(sessionId, entryId, { decision }, device)
  }

  /** What became of a change the user confirmed, or of one undone later. */
  settingsSettled(sessionId: string, entryId: string, outcome: SettingsChangeOutcome): void {
    const live = this.live.get(sessionId)
    if (live?.thread.byId[entryId]?.kind !== 'settings_change') return
    this.emit(live, [{ op: 'entry.update', id: entryId, changes: { outcome } }])
  }

  /** Creates an inline GenUI card in the session thread; arms a wait when `blocking`. */
  genuiCreated(
    sessionId: string,
    req: GenUiCreateRequest,
    waitMs: number,
  ): GenUiCreateResult | null {
    const live = this.live.get(sessionId)
    if (!live) return null
    const entry: GenUiEntry = {
      kind: 'genui',
      id: this.nextId(live),
      format: GENUI_FORMAT,
      mode: req.mode,
      title: req.title,
      interaction: req.interaction,
      status: req.interaction === 'blocking' ? 'waiting' : 'active',
      ...(req.spec ? { spec: req.spec } : {}),
      ...(req.html ? { html: req.html } : {}),
      ...(req.height !== undefined ? { height: req.height } : {}),
      state: { ...req.state },
      initialState: { ...req.state },
      fallbackMarkdown: req.fallbackMarkdown,
      after: agentEntryBefore(live.thread),
      at: this.now(),
    }
    this.emit(live, [{ op: 'entry.add', entry }])
    if (req.interaction === 'blocking') {
      const answer = this.armGenUiWait(live, entry.id, entry.title, waitMs)
      return { entryId: entry.id, status: 'waiting', answer }
    }
    this.touch(live.id)
    return { entryId: entry.id, status: 'active' }
  }

  /** Updates an existing inline GenUI card in place (spec, state patch, title, or status). */
  genuiUpdated(
    sessionId: string,
    entryId: string,
    req: GenUiUpdateRequest,
    waitMs: number,
  ): GenUiUpdateResult | null {
    const live = this.live.get(sessionId)
    if (!live) return null
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'genui') return null
    const nextMode = req.mode ?? (req.html && !req.spec ? 'html' : entry.mode)
    const nextTitle = req.title ?? entry.title
    const nextSpec = req.spec ?? entry.spec
    const nextHtml = req.html ?? entry.html
    const nextHeight = req.height ?? entry.height
    const nextState: GenUiState = req.patchState
      ? { ...entry.state, ...req.patchState }
      : entry.state
    const nextInteraction = req.interaction ?? entry.interaction
    const nextStatus =
      req.status ??
      (nextInteraction === 'blocking' && entry.status === 'active'
        ? 'waiting'
        : nextInteraction === 'passive' && entry.status === 'waiting'
          ? 'active'
          : entry.status)
    const fallbackMarkdown =
      req.fallbackMarkdown ??
      buildGenUiFallbackMarkdown(nextTitle, nextSpec, nextState, entry.submission)

    this.emit(live, [
      {
        op: 'entry.update',
        id: entryId,
        changes: {
          mode: nextMode,
          title: nextTitle,
          interaction: nextInteraction,
          status: nextStatus,
          ...(nextSpec ? { spec: nextSpec } : {}),
          ...(nextHtml ? { html: nextHtml } : {}),
          ...(nextHeight !== undefined ? { height: nextHeight } : {}),
          state: nextState,
          fallbackMarkdown,
        },
      },
    ])

    let answer: Promise<GenUiAnswer> | undefined
    if (nextStatus === 'waiting' && !this.genuiWaits.has(entryId)) {
      answer = this.armGenUiWait(live, entryId, nextTitle, waitMs)
    } else if (nextStatus !== 'waiting' && this.genuiWaits.has(entryId)) {
      const resolve = this.genuiWaits.get(entryId)
      this.genuiWaits.delete(entryId)
      live.origins.delete(`genui:${entryId}`)
      this.stopWaiting(live)
      this.updateBadge()
      resolve?.({ kind: 'dismissed' })
    }
    this.touch(live.id)
    return {
      entryId,
      status: nextStatus,
      state: nextState,
      ...(answer ? { answer } : {}),
    }
  }

  /** Persists local interactive state changes on an inline GenUI card without waking the agent. */
  async saveGenUiState(sessionId: string, entryId: string, state: GenUiState): Promise<void> {
    this.recordOf(sessionId)
    const live = await this.revive(sessionId)
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'genui') throw notFound(t('session.waiting.genui.gone'))
    if (entry.status !== 'active' && entry.status !== 'waiting') return
    const fallbackMarkdown = buildGenUiFallbackMarkdown(
      entry.title,
      entry.spec,
      state,
      entry.submission,
    )
    this.emit(live, [{ op: 'entry.update', id: entryId, changes: { state, fallbackMarkdown } }])
    this.persist(live)
  }

  /** Handles a GenUI card submission: resolves blocking waits or starts a passive follow-up turn. */
  async submitGenUi(
    params: {
      sessionId: string
      entryId: string
      action: string
      label?: string
      summary?: string
      state: GenUiState
      payload?: GenUiState
    },
    portId?: string,
    device?: FromDevice,
  ): Promise<void> {
    this.recordOf(params.sessionId)
    const live = await this.revive(params.sessionId)
    const entry = live.thread.byId[params.entryId]
    if (entry?.kind !== 'genui') throw notFound(t('session.waiting.genui.gone'))

    const summary = params.summary?.trim() || params.label?.trim() || undefined
    const submission: GenUiSubmission = {
      action: params.action,
      state: params.state,
      ...(params.payload !== undefined ? { payload: params.payload } : {}),
      ...(summary !== undefined ? { summary } : {}),
      submittedAt: this.now(),
    }

    if (entry.status === 'waiting') {
      if (!this.genuiWaits.has(params.entryId)) {
        throw new HostError('not_found', t('session.waiting.genui.answered'), {
          reason: ALREADY_ANSWERED,
          device: entry.device ?? null,
        })
      }
      this.settleGenUi(params.sessionId, params.entryId, { kind: 'submitted', submission }, device)
      return
    }

    if (entry.interaction === 'blocking') {
      throw new HostError('not_found', t('session.waiting.genui.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }

    const fallbackMarkdown = buildGenUiFallbackMarkdown(
      entry.title,
      entry.spec,
      params.state,
      submission,
    )
    this.emit(live, [
      {
        op: 'entry.update',
        id: params.entryId,
        changes: {
          state: params.state,
          status: 'submitted',
          submission,
          fallbackMarkdown,
          ...(device ? { device } : {}),
        },
      },
    ])
    this.persist(live)
    this.touch(live.id)

    const notice = formatGenUiActionNotice({
      entryId: entry.id,
      title: entry.title,
      action: params.action,
      summary: summary ?? params.action,
      state: params.state,
      ...(params.payload !== undefined ? { payload: params.payload } : {}),
    })
    await this.queue(params.sessionId, [{ type: 'text', text: notice }], portId, device)
  }

  /** Dismisses a waiting or active GenUI card without submitting. */
  async dismissGenUi(sessionId: string, entryId: string, device?: FromDevice): Promise<void> {
    this.recordOf(sessionId)
    const live = await this.revive(sessionId)
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'genui') throw notFound(t('session.waiting.genui.gone'))
    if (entry.status === 'waiting') {
      this.settleGenUi(sessionId, entryId, { kind: 'dismissed' }, device)
      return
    }
    if (entry.status === 'active') {
      this.emit(live, [
        {
          op: 'entry.update',
          id: entryId,
          changes: { status: 'dismissed', ...(device ? { device } : {}) },
        },
      ])
      this.persist(live)
      this.touch(live.id)
    }
  }

  /** Reads a GenUI card and its session's project path for Artifact promotion. */
  async genuiForPromote(
    sessionId: string,
    entryId: string,
  ): Promise<{ projectPath: string; entry: GenUiEntry }> {
    const record = this.recordOf(sessionId)
    const live = await this.revive(sessionId)
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'genui') throw notFound(t('session.waiting.genui.gone'))
    return { projectPath: record.projectPath, entry }
  }

  /** Records the Artifact id on a GenUI card after promoting it into the project's Artifacts. */
  async genuiPromoted(sessionId: string, entryId: string, artifactId: string): Promise<void> {
    this.recordOf(sessionId)
    const live = await this.revive(sessionId)
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'genui') return
    this.emit(live, [{ op: 'entry.update', id: entryId, changes: { artifactId } }])
    this.persist(live)
    this.touch(live.id)
  }

  private armGenUiWait(
    live: Live,
    entryId: string,
    title: string,
    waitMs: number,
  ): Promise<GenUiAnswer> {
    live.origins.set(`genui:${entryId}`, entryId)
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.update(live, { status: 'awaiting_permission' })
    }
    this.touch(live.id)
    this.updateBadge()
    this.deps.events.attention(
      live.id,
      'permission',
      this.titleOf(live),
      t('attention.genui', { title }),
      { id: entryId },
    )
    return new Promise<GenUiAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleGenUi(live.id, entryId, { kind: 'expired' }),
        waitMs,
      )
      this.genuiWaits.set(entryId, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
  }

  private settleGenUi(
    sessionId: string,
    entryId: string,
    answer: GenUiAnswer,
    device?: FromDevice,
  ): void {
    const resolve = this.genuiWaits.get(entryId)
    this.genuiWaits.delete(entryId)
    const live = this.live.get(sessionId)
    if (live) {
      live.origins.delete(`genui:${entryId}`)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'genui' && entry.status === 'waiting') {
        if (answer.kind === 'submitted') {
          const fallbackMarkdown = buildGenUiFallbackMarkdown(
            entry.title,
            entry.spec,
            answer.submission.state,
            answer.submission,
          )
          this.emit(live, [
            {
              op: 'entry.update',
              id: entryId,
              changes: {
                state: answer.submission.state,
                status: 'submitted',
                submission: answer.submission,
                fallbackMarkdown,
                ...(device ? { device } : {}),
              },
            },
          ])
        } else {
          this.emit(live, [
            {
              op: 'entry.update',
              id: entryId,
              changes: { status: 'dismissed', ...(device ? { device } : {}) },
            },
          ])
        }
      }
      this.stopWaiting(live)
      this.touch(live.id)
      this.updateBadge()
    }
    resolve?.(answer)
  }

  /**
   * An agent wants to add an MCP server to the library or turn library servers on or off: a card
   * in the thread that waits for the user as a permission request does, in every mode, and settles
   * with their answer, `expired` after `waitMs`, or `ended` with the turn.
   */
  mcpAsked(
    sessionId: string,
    ask: McpAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<McpAnswer> } | null {
    const live = this.live.get(sessionId)
    if (!live) return null
    const entry: McpChangeEntry = {
      kind: 'mcp_change',
      id: this.nextId(live),
      ...ask,
      restore: null,
      expiresAt: Date.now() + waitMs,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`mcp:${entry.id}`, entry.id)
    this.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.update(live, { status: 'awaiting_permission' })
    this.touch(live.id)
    this.updateBadge()
    const titles = [...new Set(ask.items.map((item) => item.title))]
    const body = ask.server
      ? t('attention.mcpAdd', { name: ask.server.title })
      : t(ask.items.every((item) => item.to) ? 'attention.mcpOn' : 'attention.mcpOff', {
          name: listOf(titles),
        })
    if (live.record.origin === 'routine' && !live.routineTurnEnded) {
      this.deps.routine?.current?.waiting(live.id, true, body)
    } else {
      this.deps.events.attention(live.id, 'permission', this.titleOf(live), body, { id: entry.id })
    }
    const answer = new Promise<McpAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleMcp(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.mcpWaits.set(entry.id, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  /** A window's or a device's answer to an MCP library card; the first one counts. */
  answerMcp(
    sessionId: string,
    entryId: string,
    decision: 'confirm' | 'decline',
    device?: FromDevice,
  ): void {
    this.recordOf(sessionId)
    const live = this.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'mcp_change') throw notFound(t('session.waiting.mcpChange.gone'))
    if (entry.outcome !== null || !this.mcpWaits.has(entryId)) {
      throw new HostError('not_found', t('session.waiting.mcpChange.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    this.settleMcp(sessionId, entryId, { decision }, device)
  }

  /** What became of an MCP library card the user approved, with what its switches did. */
  mcpSettled(
    sessionId: string,
    entryId: string,
    outcome: McpChangeOutcome,
    restore?: McpChangeEntry['restore'],
  ): void {
    const live = this.live.get(sessionId)
    if (live?.thread.byId[entryId]?.kind !== 'mcp_change') return
    this.emit(live, [
      {
        op: 'entry.update',
        id: entryId,
        changes: { outcome, ...(restore !== undefined ? { restore } : {}) },
      },
    ])
  }

  /** A switch line's change, for its undo: what it did, once it was made and not undone. */
  mcpChange(sessionId: string, entryId: string): NonNullable<McpChangeEntry['restore']> {
    this.recordOf(sessionId)
    const entry = this.live.get(sessionId)?.thread.byId[entryId]
    if (entry?.kind !== 'mcp_change') throw notFound(t('session.waiting.mcpChange.noChange'))
    if (
      entry.action !== 'switch' ||
      entry.restore === null ||
      entry.outcome?.kind !== 'done' ||
      entry.outcome.undone ||
      entry.outcome.stale
    ) {
      throw new HostError('conflict', t('session.waiting.mcpChange.noUndo'))
    }
    return entry.restore
  }

  private settleMcp(
    sessionId: string,
    entryId: string,
    answer: McpAnswer,
    device?: FromDevice,
  ): void {
    const resolve = this.mcpWaits.get(entryId)
    this.mcpWaits.delete(entryId)
    const live = this.live.get(sessionId)
    if (live) {
      live.origins.delete(`mcp:${entryId}`)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'mcp_change' && entry.outcome === null) {
        // Confirm is settled by what doing it gives; the card holds until then.
        if (answer.decision !== 'confirm') {
          const outcome: McpChangeOutcome = {
            kind: answer.decision === 'decline' ? 'declined' : answer.decision,
          }
          this.emit(live, [
            {
              op: 'entry.update',
              id: entryId,
              changes: { outcome, ...(device ? { device } : {}) },
            },
          ])
        } else if (device) {
          this.emit(live, [{ op: 'entry.update', id: entryId, changes: { device } }])
        }
      }
      this.stopWaiting(live)
      if (live.record.origin === 'routine' && waitingCount(live) === 0) {
        this.deps.routine?.current?.waiting(live.id, false)
      }
      this.touch(live.id)
      this.updateBadge()
    }
    resolve?.(answer)
  }

  /** A settings line's change, for its undo: the rows it set, once it was made and not undone. */
  settingsChange(sessionId: string, entryId: string): SettingChangeItem[] {
    this.recordOf(sessionId)
    const entry = this.live.get(sessionId)?.thread.byId[entryId]
    if (entry?.kind !== 'settings_change') throw notFound(t('session.waiting.settings.noChange'))
    if (entry.outcome?.kind !== 'changed' || entry.outcome.undone || entry.outcome.stale) {
      throw new HostError('conflict', t('session.waiting.settings.noUndo'))
    }
    return entry.items
  }

  private settleSettings(
    sessionId: string,
    entryId: string,
    answer: SettingsAnswer,
    device?: FromDevice,
  ): void {
    const resolve = this.settingsWaits.get(entryId)
    this.settingsWaits.delete(entryId)
    const live = this.live.get(sessionId)
    if (live) {
      live.origins.delete(`settings:${entryId}`)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'settings_change' && entry.outcome === null) {
        // Change is settled by what applying it gives; the card holds until then.
        if (answer.decision !== 'change') {
          const outcome: SettingsChangeOutcome = {
            kind: answer.decision === 'keep' ? 'declined' : answer.decision,
          }
          this.emit(live, [
            {
              op: 'entry.update',
              id: entryId,
              changes: { outcome, ...(device ? { device } : {}) },
            },
          ])
        } else if (device) {
          this.emit(live, [{ op: 'entry.update', id: entryId, changes: { device } }])
        }
      }
      this.stopWaiting(live)
      this.touch(live.id)
      this.updateBadge()
    }
    resolve?.(answer)
  }

  /**
   * An agent wants to create, change, delete or run a Routine: a card in the thread that waits for
   * the user as a permission request does, in every mode, and settles with their answer,
   * `expired` after `waitMs`, or `ended` with the turn. A Routine's own run waits for it too.
   */
  routineAsked(
    sessionId: string,
    ask: RoutineAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<RoutineAnswer> } | null {
    const live = this.live.get(sessionId)
    if (!live) return null
    const entry: RoutineChangeEntry = {
      kind: 'routine_change',
      id: this.nextId(live),
      ...ask,
      expiresAt: Date.now() + waitMs,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`routine:${entry.id}`, entry.id)
    this.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.update(live, { status: 'awaiting_permission' })
    this.touch(live.id)
    this.updateBadge()
    const body = t(ROUTINE_ATTENTION[ask.action], { name: ask.routine.name })
    if (live.record.origin === 'routine' && !live.routineTurnEnded) {
      this.deps.routine?.current?.waiting(live.id, true, body)
    } else {
      this.deps.events.attention(live.id, 'permission', this.titleOf(live), body, { id: entry.id })
    }
    const answer = new Promise<RoutineAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleRoutine(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.routineWaits.set(entry.id, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  /** A window's or a device's answer to a Routine card; the first one counts. */
  answerRoutine(
    sessionId: string,
    entryId: string,
    decision: 'confirm' | 'decline',
    device?: FromDevice,
  ): void {
    this.recordOf(sessionId)
    const live = this.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'routine_change') throw notFound(t('session.waiting.routine.gone'))
    if (entry.outcome !== null || !this.routineWaits.has(entryId)) {
      throw new HostError('not_found', t('session.waiting.routine.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    this.settleRoutine(sessionId, entryId, { decision }, device)
  }

  /** What became of a Routine card the user approved. */
  routineSettled(sessionId: string, entryId: string, outcome: RoutineChangeOutcome): void {
    const live = this.live.get(sessionId)
    if (live?.thread.byId[entryId]?.kind !== 'routine_change') return
    this.emit(live, [{ op: 'entry.update', id: entryId, changes: { outcome } }])
  }

  private settleRoutine(
    sessionId: string,
    entryId: string,
    answer: RoutineAnswer,
    device?: FromDevice,
  ): void {
    const resolve = this.routineWaits.get(entryId)
    this.routineWaits.delete(entryId)
    const live = this.live.get(sessionId)
    if (live) {
      live.origins.delete(`routine:${entryId}`)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'routine_change' && entry.outcome === null) {
        // Confirm is settled by what doing it gives; the card holds until then.
        if (answer.decision !== 'confirm') {
          const outcome: RoutineChangeOutcome = {
            kind: answer.decision === 'decline' ? 'declined' : answer.decision,
          }
          this.emit(live, [
            {
              op: 'entry.update',
              id: entryId,
              changes: { outcome, ...(device ? { device } : {}) },
            },
          ])
        } else if (device) {
          this.emit(live, [{ op: 'entry.update', id: entryId, changes: { device } }])
        }
      }
      this.stopWaiting(live)
      if (live.record.origin === 'routine' && waitingCount(live) === 0) {
        this.deps.routine?.current?.waiting(live.id, false)
      }
      this.touch(live.id)
      this.updateBadge()
    }
    resolve?.(answer)
  }

  /** Prompts a mandatory confirmation card for Bot create/update/delete/role edits in all modes. */
  botAsked(
    sessionId: string,
    ask: BotAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<BotAnswer> } | null {
    const live = this.live.get(sessionId)
    if (!live) return null
    const entry: BotChangeEntry = {
      kind: 'bot_change',
      id: this.nextId(live),
      ...ask,
      expiresAt: Date.now() + waitMs,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`bot:${entry.id}`, entry.id)
    this.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.update(live, { status: 'awaiting_permission' })
    }
    this.touch(live.id)
    this.updateBadge()
    const body = t(BOT_ATTENTION[ask.action], { name: ask.bot.name })
    this.deps.events.attention(live.id, 'permission', this.titleOf(live), body, { id: entry.id })
    const answer = new Promise<BotAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleBot(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.botWaits.set(entry.id, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  /** Handles a user's confirm/decline decision on a Bot confirmation card. */
  answerBotChange(
    sessionId: string,
    entryId: string,
    decision: 'confirm' | 'decline',
    keepSessions?: boolean,
    device?: FromDevice,
    createdBotId?: string,
  ): void {
    this.recordOf(sessionId)
    const live = this.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'bot_change') throw notFound(t('session.waiting.bot.gone'))
    if (entry.outcome !== null || !this.botWaits.has(entryId)) {
      throw new HostError('not_found', t('session.waiting.bot.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    this.settleBot(
      sessionId,
      entryId,
      decision === 'confirm'
        ? {
            decision: 'confirm',
            keepSessions,
            ...(createdBotId ? { createdBotId } : {}),
          }
        : { decision: 'decline' },
      device,
    )
  }

  /** Records the settled outcome on a Bot confirmation card entry. */
  botSettled(sessionId: string, entryId: string, outcome: BotChangeOutcome): void {
    const live = this.live.get(sessionId)
    if (live?.thread.byId[entryId]?.kind !== 'bot_change') return
    this.emit(live, [{ op: 'entry.update', id: entryId, changes: { outcome } }])
  }

  private settleBot(
    sessionId: string,
    entryId: string,
    answer: BotAnswer,
    device?: FromDevice,
  ): void {
    const resolve = this.botWaits.get(entryId)
    this.botWaits.delete(entryId)
    const live = this.live.get(sessionId)
    if (live) {
      live.origins.delete(`bot:${entryId}`)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'bot_change' && entry.outcome === null) {
        if (answer.decision !== 'confirm') {
          const outcome: BotChangeOutcome = {
            kind: answer.decision === 'decline' ? 'declined' : answer.decision,
          }
          this.emit(live, [
            {
              op: 'entry.update',
              id: entryId,
              changes: { outcome, ...(device ? { device } : {}) },
            },
          ])
        } else if (device) {
          this.emit(live, [{ op: 'entry.update', id: entryId, changes: { device } }])
        }
      }
      this.stopWaiting(live)
      this.touch(live.id)
      this.updateBadge()
    }
    resolve?.(answer)
  }

  /** Prompts a Just-In-Time target authorization card for a Bot accessing an unassigned host/project. */
  botTargetAccessAsked(
    sessionId: string,
    ask: BotTargetAccessAsk,
    waitMs: number,
  ): { entryId: string; answer: Promise<BotTargetAccessAnswer> } | null {
    const live = this.live.get(sessionId)
    if (!live) return null
    const entry: BotTargetAccessEntry = {
      kind: 'bot_target_access',
      id: this.nextId(live),
      ...ask,
      expiresAt: Date.now() + waitMs,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`bot-target:${entry.id}`, entry.id)
    this.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.update(live, { status: 'awaiting_permission' })
    }
    this.touch(live.id)
    this.updateBadge()
    const body = t('attention.botTargetAccess', { bot: ask.botName, host: ask.hostName })
    this.deps.events.attention(live.id, 'permission', this.titleOf(live), body, { id: entry.id })
    const answer = new Promise<BotTargetAccessAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleBotTargetAccess(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.botTargetWaits.set(entry.id, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  /** Handles a user's allow_once / allow_permanent / decline decision on a Bot target card. */
  answerBotTargetAccess(
    sessionId: string,
    entryId: string,
    decision: BotTargetAccessDecision,
    projectMode?: BotHostProjectMode,
    projectPaths?: string[],
    device?: FromDevice,
    level?: BotGrantLevel,
  ): void {
    this.recordOf(sessionId)
    const live = this.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'bot_target_access') {
      throw notFound(t('session.waiting.botTarget.gone'))
    }
    if (entry.outcome !== null || !this.botTargetWaits.has(entryId)) {
      throw new HostError('not_found', t('session.waiting.botTarget.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    if (decision === 'decline') {
      this.settleBotTargetAccess(sessionId, entryId, { decision: 'decline' }, device)
      return
    }
    const resolvedMode: BotHostProjectMode = projectMode ?? 'selected_projects'
    let resolvedPaths: string[] = []
    if (resolvedMode === 'selected_projects') {
      const wantKeys = new Set(
        (projectPaths ?? [])
          .map((p) => normalizeBotProjectPath(p, entry.platform))
          .filter((k) => k.length > 0),
      )
      resolvedPaths = entry.availableProjects
        .filter((proj) => wantKeys.has(normalizeBotProjectPath(proj.path, entry.platform)))
        .map((proj) => proj.path)
      if (resolvedPaths.length === 0) {
        throw invalidParams('Select at least one registered project to authorize.')
      }
    }
    // The user may lower the level the card asked for, never raise it.
    const asked = entry.level ?? 'read'
    const allowed = level ? minGrantLevel(asked, level) : asked
    this.settleBotTargetAccess(
      sessionId,
      entryId,
      { decision, projectMode: resolvedMode, projectPaths: resolvedPaths, level: allowed },
      device,
    )
  }

  /** Records an explicit settled outcome on a Bot target authorization card entry. */
  botTargetAccessSettled(
    sessionId: string,
    entryId: string,
    outcome: BotTargetAccessOutcome,
  ): void {
    const live = this.live.get(sessionId)
    if (live?.thread.byId[entryId]?.kind !== 'bot_target_access') return
    this.emit(live, [{ op: 'entry.update', id: entryId, changes: { outcome } }])
  }

  /** Whether a live local session is currently waiting on any user permission or confirmation card. */
  isSessionWaiting(sessionId: string): boolean {
    const live = this.live.get(sessionId)
    return live ? waitingCount(live) > 0 : false
  }

  private settleBotTargetAccess(
    sessionId: string,
    entryId: string,
    answer: BotTargetAccessAnswer,
    device?: FromDevice,
  ): void {
    const resolve = this.botTargetWaits.get(entryId)
    this.botTargetWaits.delete(entryId)
    const live = this.live.get(sessionId)
    if (live) {
      live.origins.delete(`bot-target:${entryId}`)
      live.lateCards.delete(entryId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'bot_target_access' && entry.outcome === null) {
        const outcome: BotTargetAccessOutcome =
          answer.decision === 'allow_once' || answer.decision === 'allow_permanent'
            ? {
                decision: answer.decision,
                projectMode: answer.projectMode,
                projectPaths: answer.projectPaths,
                ...(answer.level ? { level: answer.level } : {}),
              }
            : { decision: answer.decision }
        this.emit(live, [
          {
            op: 'entry.update',
            id: entryId,
            changes: { outcome, ...(device ? { device } : {}) },
          },
        ])
      }
      this.stopWaiting(live)
      this.touch(live.id)
      this.updateBadge()
    }
    resolve?.(answer)
  }

  /** Prompts Card 1: session-scoped Managed SSH access lease request. */
  sshAccessAsked(
    sessionId: string,
    draft: SshAccessAskDraft,
    waitMs = SSH_APPROVAL_WAIT_MS,
  ): { entryId: string; answer: Promise<SshAccessAnswer> } | null {
    const live = this.live.get(sessionId)
    if (!live) return null
    const entry: Extract<ThreadEntry, { kind: 'ssh_access' }> = {
      kind: 'ssh_access',
      id: this.nextId(live),
      ...draft,
      expiresAt: Date.now() + waitMs,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`ssh-access:${entry.id}`, entry.id)
    this.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.update(live, { status: 'awaiting_permission' })
    }
    this.touch(live.id)
    this.updateBadge()
    const body = t('attention.sshAccess', { count: draft.targets.length })
    this.deps.events.attention(live.id, 'permission', this.titleOf(live), body, { id: entry.id })
    const answer = new Promise<SshAccessAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleSshAccessWait(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.sshAccessWaits.set(entry.id, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  answerSshAccess(
    sessionId: string,
    entryId: string,
    decision: 'allow' | 'allow_readonly' | 'deny',
    durationMinutes?: SshLeaseDurationMinutes,
    device?: FromDevice,
  ): void {
    this.recordOf(sessionId)
    const live = this.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'ssh_access') {
      throw notFound(t('session.waiting.ssh.gone'))
    }
    if (entry.outcome !== null || !this.sshAccessWaits.has(entryId)) {
      throw new HostError('not_found', t('session.waiting.ssh.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    if (decision === 'deny') {
      this.settleSshAccessWait(sessionId, entryId, { decision: 'deny', device })
      return
    }
    this.settleSshAccessWait(sessionId, entryId, {
      decision,
      durationMinutes: durationMinutes ?? entry.defaultDurationMinutes,
      device,
    })
  }

  sshAccessSettled(
    sessionId: string,
    entryId: string,
    outcome: Extract<ThreadEntry, { kind: 'ssh_access' }>['outcome'],
    device?: FromDevice,
  ): void {
    const live = this.live.get(sessionId)
    if (!live || live.thread.byId[entryId]?.kind !== 'ssh_access') return
    live.origins.delete(`ssh-access:${entryId}`)
    this.emit(live, [
      {
        op: 'entry.update',
        id: entryId,
        changes: { outcome, ...(device ? { device } : {}) },
      },
    ])
    this.stopWaiting(live)
    this.touch(live.id)
    this.updateBadge()
  }

  sshLeaseRevoked(sessionId: string, leaseId: string, closedConnections: number): void {
    const live = this.live.get(sessionId)
    if (!live) return
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (
        entry?.kind === 'ssh_access' &&
        entry.outcome?.kind === 'granted' &&
        entry.outcome.leaseId === leaseId
      ) {
        this.emit(live, [
          {
            op: 'entry.update',
            id,
            changes: {
              outcome: {
                ...entry.outcome,
                revoked: true,
                closedConnections,
              },
            },
          },
        ])
      }
    }
  }

  /** Prompts Card 2: Managed SSH command execution approval. */
  sshExecAsked(
    sessionId: string,
    draft: SshExecAskDraft,
    waitMs = SSH_APPROVAL_WAIT_MS,
  ): { entryId: string; answer: Promise<SshExecAnswer> } | null {
    const live = this.live.get(sessionId)
    if (!live) return null
    const entry: Extract<ThreadEntry, { kind: 'ssh_exec' }> = {
      kind: 'ssh_exec',
      id: this.nextId(live),
      ...draft,
      expiresAt: Date.now() + waitMs,
      phase: 'pending_exec',
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.origins.set(`ssh-exec:${entry.id}`, entry.id)
    this.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.update(live, { status: 'awaiting_permission' })
    }
    this.touch(live.id)
    this.updateBadge()
    // Keep lock-screen push body redacted (counts + tier only, never the raw command).
    const body = draft.hasProduction
      ? t('attention.sshExecProd', { count: draft.targets.length })
      : t('attention.sshExec', { count: draft.targets.length })
    this.deps.events.attention(live.id, 'permission', this.titleOf(live), body, { id: entry.id })
    const answer = new Promise<SshExecAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleSshExecWait(sessionId, entry.id, { decision: 'expired' }),
        waitMs,
      )
      this.sshExecWaits.set(entry.id, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
    return { entryId: entry.id, answer }
  }

  sshExecDirect(sessionId: string, draft: SshExecAskDraft): string | null {
    const live = this.live.get(sessionId)
    if (!live) return null
    const entry: Extract<ThreadEntry, { kind: 'ssh_exec' }> = {
      kind: 'ssh_exec',
      id: this.nextId(live),
      ...draft,
      expiresAt: null,
      phase: 'rolling',
      progress: { completed: 0, total: draft.targets.length },
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    this.emit(live, [{ op: 'entry.add', entry }])
    return entry.id
  }

  sshExecUpdated(
    sessionId: string,
    entryId: string,
    changes: Partial<
      Pick<
        Extract<ThreadEntry, { kind: 'ssh_exec' }>,
        'phase' | 'canaryResult' | 'progress' | 'expiresAt' | 'outcome' | 'device'
      >
    >,
  ): void {
    const live = this.live.get(sessionId)
    if (!live || live.thread.byId[entryId]?.kind !== 'ssh_exec') return
    if (changes.phase === 'settled') {
      live.origins.delete(`ssh-exec:${entryId}`)
      live.origins.delete(`ssh-rollout:${entryId}`)
    }
    this.emit(live, [{ op: 'entry.update', id: entryId, changes }])
    if (changes.phase === 'settled') {
      this.stopWaiting(live)
      this.updateBadge()
    }
    this.touch(live.id)
  }

  answerSshExec(
    sessionId: string,
    entryId: string,
    decision: 'run' | 'deny',
    canary?: boolean,
    canaryAlias?: string,
    device?: FromDevice,
  ): void {
    this.recordOf(sessionId)
    const live = this.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'ssh_exec') {
      throw notFound(t('session.waiting.ssh.gone'))
    }
    if (entry.phase !== 'pending_exec' || !this.sshExecWaits.has(entryId)) {
      throw new HostError('not_found', t('session.waiting.ssh.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    if (decision === 'deny') {
      this.settleSshExecWait(sessionId, entryId, { decision: 'deny', device })
      return
    }
    this.settleSshExecWait(sessionId, entryId, {
      decision: 'run',
      canary: canary ?? entry.defaultCanary,
      canaryAlias: canaryAlias ?? entry.canaryTargetAlias,
      device,
    })
  }

  /** Prompts Card 3: Canary result confirmation before continuing rollout. */
  sshRolloutAsked(
    sessionId: string,
    entryId: string,
    waitMs = SSH_APPROVAL_WAIT_MS,
  ): Promise<SshRolloutAnswer> {
    const live = this.live.get(sessionId)
    if (!live || live.thread.byId[entryId]?.kind !== 'ssh_exec') {
      return Promise.resolve({ decision: 'ended' })
    }
    live.origins.set(`ssh-rollout:${entryId}`, entryId)
    this.emit(live, [
      { op: 'entry.update', id: entryId, changes: { expiresAt: Date.now() + waitMs } },
    ])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready') {
      this.update(live, { status: 'awaiting_permission' })
    }
    this.touch(live.id)
    this.updateBadge()
    const body = t('attention.sshCanary')
    this.deps.events.attention(live.id, 'permission', this.titleOf(live), body, { id: entryId })
    return new Promise<SshRolloutAnswer>((resolve) => {
      const timer = setTimeout(
        () => this.settleSshRolloutWait(sessionId, entryId, { decision: 'expired' }),
        waitMs,
      )
      this.sshRolloutWaits.set(entryId, (given) => {
        clearTimeout(timer)
        resolve(given)
      })
    })
  }

  answerSshRollout(
    sessionId: string,
    entryId: string,
    decision: 'continue' | 'stop',
    device?: FromDevice,
  ): void {
    this.recordOf(sessionId)
    const live = this.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'ssh_exec') {
      throw notFound(t('session.waiting.ssh.gone'))
    }
    if (entry.phase !== 'pending_rollout' || !this.sshRolloutWaits.has(entryId)) {
      throw new HostError('not_found', t('session.waiting.ssh.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    this.settleSshRolloutWait(sessionId, entryId, { decision, device })
  }

  /** Records Card 4: hard security block for host key mismatch or unverified host. */
  sshAlertRecorded(sessionId: string, draft: SshAlertDraft): void {
    const live = this.live.get(sessionId)
    if (!live) return
    const entry: Extract<ThreadEntry, { kind: 'ssh_alert' }> = {
      kind: 'ssh_alert',
      id: this.nextId(live),
      ...draft,
      after: agentEntryBefore(live.thread),
    }
    this.emit(live, [{ op: 'entry.add', entry }])
    this.touch(live.id)
  }

  private settleSshAccessWait(sessionId: string, entryId: string, answer: SshAccessAnswer): void {
    const resolve = this.sshAccessWaits.get(entryId)
    this.sshAccessWaits.delete(entryId)
    const live = this.live.get(sessionId)
    if (live) {
      live.origins.delete(`ssh-access:${entryId}`)
      this.stopWaiting(live)
      this.updateBadge()
    }
    resolve?.(answer)
  }

  private settleSshExecWait(sessionId: string, entryId: string, answer: SshExecAnswer): void {
    const resolve = this.sshExecWaits.get(entryId)
    this.sshExecWaits.delete(entryId)
    const live = this.live.get(sessionId)
    if (live) {
      live.origins.delete(`ssh-exec:${entryId}`)
      this.stopWaiting(live)
      this.updateBadge()
    }
    resolve?.(answer)
  }

  private settleSshRolloutWait(sessionId: string, entryId: string, answer: SshRolloutAnswer): void {
    const resolve = this.sshRolloutWaits.get(entryId)
    this.sshRolloutWaits.delete(entryId)
    const live = this.live.get(sessionId)
    if (live) {
      live.origins.delete(`ssh-rollout:${entryId}`)
      this.stopWaiting(live)
      this.updateBadge()
    }
    resolve?.(answer)
  }

  /** Creates one of a Bot's chats, bound to its workspace directory. */
  async createBotMainSession(params: {
    bot: Bot
    workspaceDir: string
    workspaceScoped: boolean
    title: string
    level?: BotGrantLevel
  }): Promise<{ sessionId: string }> {
    const { agents } = this.deps
    if (!agents.has(params.bot.agentId)) {
      throw invalidParams(t('agent.unknown', { agent: params.bot.agentId }))
    }
    agents.assertEnabled(params.bot.agentId)
    await mkdir(params.workspaceDir, { recursive: true })
    const now = this.now()
    const record: SessionRecord = {
      id: randomUUID(),
      agentId: params.bot.agentId,
      acpSessionId: '',
      projectPath: params.workspaceDir,
      title: params.title,
      titleSource: 'written',
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      parentId: null,
      origin: 'bot_main',
      bot: {
        botId: params.bot.id,
        role: 'main',
        homeHostId: null,
        botName: params.bot.name,
        botHandle: params.bot.handle,
      },
      description: null,
      branch: null,
    }
    const live = this.makeLive(record, false, 'starting')
    live.unread = false
    live.used = true
    // A chat runs in the Bot's own folder at its level, read-write + commands unless chosen.
    this.configureBotLevel(live, params.bot.agentId, params.level ?? BOT_WORKSPACE_LEVEL, null)
    this.touch(live.id)
    try {
      const built = this.buildBotStartOptions(
        params.bot.agentId,
        this.deps.options?.rememberedOf(params.bot.agentId) ?? {},
        {
          model: params.bot.model,
          effort: params.bot.effort,
        },
      )
      if (built.explicitCategories.size > 0) live.explicitStartCategories = built.explicitCategories
      if (built.explicitKeys.size > 0) live.skipRememberKeys = built.explicitKeys
      live.startValues = this.scopedStartValues(params.bot.agentId, built.values)
      await this.startNew(live)
    } catch (error) {
      if (this.live.get(live.id) === live) {
        this.dropLive(live)
        this.forget(live.id)
      }
      throw error
    }
    return { sessionId: live.id }
  }

  /** Creates a local Bot work session in the target project with worktree and scope support. */
  async createBotWorkSession(params: {
    projectPath: string
    agentId: AgentId
    model: string | null
    prompt: string
    title: string
    /** Level to run at: the lower of the grant and the entry's ceiling. */
    level: BotGrantLevel
    /** Optional explicit mode requested via `start_session(mode: ...)` after clamping. */
    mode?: string | null
    /** Reasoning effort to start with; absent keeps the agent's own. */
    effort?: string | null
    /** Optional extra config options (e.g. resolved speed tier). */
    options?: Record<string, string | boolean>
    /** Legacy hint; worktree allocation is decided from `level` and target folder. */
    worktree?: boolean
    /** Set false for Bot-only extra folders so they are never added to the sidebar project list. */
    registerProject?: boolean
    bot: BotSessionRef
  }): Promise<{ sessionId: string; branch: string | null }> {
    const { agents, projects, scratch } = this.deps
    if (!agents.has(params.agentId)) {
      throw invalidParams(t('agent.unknown', { agent: params.agentId }))
    }
    agents.assertEnabled(params.agentId)
    const projectPath = await projects.resolveDirectory(params.projectPath)
    if (!scratch.contains(projectPath) && params.registerProject !== false) {
      await projects.add(projectPath)
    }
    // Someone else's text never reaches full access, whatever the caller passed.
    const level =
      params.bot.sourceKind === undefined || isOwnerBotSource(params.bot.sourceKind)
        ? params.level
        : minGrantLevel(params.level, 'commands')
    let worktree: WorktreeRecord | undefined
    let newWorktree = false
    if (botWorktreeForLevel(level, { extraFolder: params.registerProject === false })) {
      worktree = await this.createBotWorktree(projectPath, params.title)
      newWorktree = worktree !== undefined
    }
    const now = this.now()
    const projectOwner = this.projectOwnerOf(projectPath)
    const folders = worktree ? undefined : await this.sessionFoldersOf(projectPath, projectOwner)
    const record: SessionRecord = {
      id: randomUUID(),
      agentId: params.agentId,
      acpSessionId: '',
      projectPath,
      ...(projectOwner ? { projectOwner } : {}),
      ...(folders && folders.length > 1 ? { folders: [...folders] } : {}),
      ...(worktree ? { worktree } : {}),
      title: params.title,
      titleSource: 'written',
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      parentId: null,
      origin: 'bot_work',
      bot: params.bot,
      description: null,
      branch: worktree?.branch ?? null,
    }
    const live = this.makeLive(record, false, 'starting')
    live.unread = false
    live.used = true
    const requestedMode = params.bot.sourceKind === 'main' ? (params.mode ?? null) : null
    const extraOptions = params.options ?? {}
    this.configureBotLevel(live, params.agentId, level, requestedMode)
    const content: UserContent[] = [{ type: 'text', text: params.prompt }]
    const fromBot = this.botWorkFromSession(params.bot)
    live.first = {
      content,
      entryId: this.addPrompt(live, content, now, fromBot),
      from: fromBot,
    }
    this.touch(live.id)
    if (newWorktree && worktree) this.prepareWorktree(projectPath, worktree)
    try {
      const built = this.buildBotStartOptions(
        params.agentId,
        {
          ...this.deps.options?.rememberedOf(params.agentId),
          ...extraOptions,
        },
        { model: params.model, effort: params.effort ?? null },
      )
      if (built.explicitCategories.size > 0) live.explicitStartCategories = built.explicitCategories
      const mergedOptions = built.values
      if (live.routineScope !== null || live.routineMode !== null) {
        live.startValues = this.scopedStartValues(params.agentId, mergedOptions)
      } else {
        live.startValues = this.scopedStartValues(params.agentId, mergedOptions)
        // Carry over an explicit non-ranked mode (e.g. OpenCode plan/build) when allowed.
        const harness = harnessOf(params.agentId)
        if (!isRanked(harness) && requestedMode !== null) {
          const modeOptId = Object.keys(extraOptions).find((k) => extraOptions[k] === requestedMode)
          if (modeOptId) live.startValues[modeOptId] = requestedMode
        }
      }
      await this.startNew(live)
    } catch (error) {
      if (this.live.get(live.id) === live) {
        this.dropLive(live)
        this.forget(live.id)
      }
      if (newWorktree && worktree) {
        this.deps.worktrees?.stop(worktree.path)
        this.dropBranchName(worktree.path)
        void this.discardWorktree(projectPath, worktree)
      }
      throw error
    }
    return { sessionId: live.id, branch: live.record.branch }
  }

  /** Inserts or updates a cross-computer dispatch card inside a Bot's main conversation. */
  upsertBotDispatchEntry(sessionId: string, draft: Omit<BotDispatchEntry, 'id' | 'after'>): void {
    const live = this.live.get(sessionId)
    if (!live) return
    const existing = Object.values(live.thread.byId).find(
      (entry): entry is BotDispatchEntry =>
        entry.kind === 'bot_dispatch' && entry.requestId === draft.requestId,
    )
    if (existing) {
      this.emit(live, [
        {
          op: 'entry.update',
          id: existing.id,
          changes: {
            status: draft.status,
            sessionId: draft.sessionId,
            branch: draft.branch,
            sourceKind: draft.sourceKind,
            sourceLabel: draft.sourceLabel,
            repliedAt: draft.repliedAt,
            summary: draft.summary,
            error: draft.error,
          },
        },
      ])
    } else {
      const entry: BotDispatchEntry = {
        ...draft,
        id: this.nextId(live),
        after: agentEntryBefore(live.thread),
      }
      this.emit(live, [{ op: 'entry.add', entry }])
    }
    this.touch(live.id)
  }

  /** Appends an @Bot handoff event row inside a regular user session or Bot main chat. */
  addBotHandoffEntry(
    sessionId: string,
    params: {
      botId: string
      botName: string
      botHandle: string
      botSessionId: string | null
      prompt: string
      fromBot?: true
    },
  ): string | null {
    const live = this.live.get(sessionId)
    if (!live) return null
    const entry: BotHandoffEntry = {
      kind: 'bot_handoff',
      id: this.nextId(live),
      botId: params.botId,
      botName: params.botName,
      botHandle: params.botHandle,
      botSessionId: params.botSessionId,
      prompt: params.prompt,
      status: 'sent',
      summary: null,
      ...(params.fromBot ? { fromBot: true as const } : {}),
      after: agentEntryBefore(live.thread),
    }
    this.emit(live, [{ op: 'entry.add', entry }])
    this.checkpoint(live)
    this.touch(live.id)
    return entry.id
  }

  /** Updates an @Bot handoff row inside a regular session, reviving closed unarchived threads as needed. */
  async updateBotHandoffEntry(
    sessionId: string,
    entryId: string,
    changes: {
      status: 'sent' | 'completed' | 'failed'
      summary: string | null
      dispatches?: BotHandoffDispatchRef[]
    },
  ): Promise<void> {
    let live = this.live.get(sessionId)
    if (!live) {
      const record = this.records.get(sessionId)
      // Skip deleted or archived source sessions without unarchiving or spawning an agent.
      if (!record || record.archivedAt !== undefined) return
      const stored = await this.readThread(record)
      const hasEntry = stored?.entries.some(
        (item) => item.entry.id === entryId && item.entry.kind === 'bot_handoff',
      )
      if (!hasEntry) return
      try {
        live = await this.revive(sessionId)
      } catch {
        return
      }
    }
    if (live.thread.byId[entryId]?.kind !== 'bot_handoff') return
    this.emit(live, [{ op: 'entry.update', id: entryId, changes }])
    if ((changes.status === 'completed' || changes.status === 'failed') && !this.inFront(live.id)) {
      live.unread = true
      this.updateBadge()
    }
    this.checkpoint(live)
    this.touch(live.id)
  }

  /** Appends a visible notice entry to a Bot main session thread, reviving closed threads without starting an agent. */
  async addBotNotice(
    sessionId: string,
    notice: {
      severity: 'info' | 'warning' | 'error'
      title: string
      description?: string
      cause?: 'reports_paused'
    },
  ): Promise<void> {
    const record = this.records.get(sessionId)
    if (!record || record.archivedAt !== undefined) return
    let live = this.live.get(sessionId)
    if (!live) {
      try {
        live = await this.revive(sessionId)
      } catch {
        return
      }
    }
    this.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.nextId(live),
          severity: notice.severity,
          title: notice.title,
          ...(notice.description ? { description: notice.description } : {}),
          ...(notice.cause ? { cause: notice.cause } : {}),
          after: agentEntryBefore(live.thread),
        },
      },
    ])
    if (!this.inFront(live.id)) {
      live.unread = true
      this.updateBadge()
    }
    this.checkpoint(live)
    this.touch(live.id)
  }

  /** Re-evaluates idle-release timers for a live session (e.g. when Bot dispatched work settles). */
  refreshSessionRelease(sessionId: string): void {
    const live = this.live.get(sessionId)
    if (live) this.refreshRelease(live)
  }

  /** Every local chat session of a Bot, archived ones included. */
  botMainSessions(botId: string): {
    id: string
    title: string
    archivedAt: number | null
    createdAt: number
    updatedAt: number
    nonEmpty: boolean
  }[] {
    return this.botRecords(botId)
      .filter((record) => record.origin === 'bot_main')
      .map((record) => ({
        id: record.id,
        title: record.customTitle ?? record.title ?? '',
        archivedAt: record.archivedAt ?? null,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        nonEmpty: this.isNonEmptyBotMain(record),
      }))
  }

  /** Whether a Bot's chat session is open, archived, or no longer one of its chats. */
  botChatState(sessionId: string, botId: string): 'active' | 'archived' | 'missing' {
    const record = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    if (!record || record.origin !== 'bot_main' || record.bot?.botId !== botId) return 'missing'
    return record.archivedAt !== undefined ? 'archived' : 'active'
  }

  /** Takes a Bot's chat out of the archive and keeps it the Bot's, unlike `unarchive`. */
  async restoreBotChat(sessionId: string): Promise<void> {
    const record = this.recordOf(sessionId)
    if (record.origin !== 'bot_main') throw invalidParams(t('session.botWork.notBotWork'))
    if (record.archivedAt === undefined) return
    delete record.archivedAt
    this.saveRecord(record.id)
  }

  /**
   * Puts one of a Bot's chats at another level while it lives: Kettu answers inside the new scope
   * from the next request on, and the agent's mode follows, so a closed chat never comes back in
   * a wider mode than its level.
   */
  async setBotChatLevel(sessionId: string, level: BotGrantLevel): Promise<void> {
    const record = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    if (!record || record.origin !== 'bot_main') return
    const { agentId } = record
    const scope =
      level !== 'full' && BOT_GATED_HARNESSES.has(harnessOf(agentId)) ? scopeOfLevel(level) : null
    const live = this.live.get(sessionId)
    if (live) {
      live.routineScope = scope
      live.startedMode = null
    }
    const wanted =
      level === 'full'
        ? (resolveWorkflowStepPermission({
            policy: { source: 'explicit', level: 'full-access' },
            targetAgentId: agentId,
            allowFullAccess: this.allowsAgentFullAccess(agentId),
          }).mode?.value ?? null)
        : askingModeForScope(agentId, scopeLevelOf(level))
    if (wanted === null) return
    const option = (live ?? (await this.revive(sessionId))).thread.session.config.find(
      (candidate) => candidate.category === 'mode' && candidate.type === 'select',
    )
    if (!option || option.value === wanted) return
    if (!option.choices?.some((choice) => choice.value === wanted)) return
    await this.setConfigOptionInternal(sessionId, option.id, wanted, { remember: false })
  }

  /** Returns whether a live session already holds conversation content. */
  private liveHasContent(live: Live): boolean {
    if (live.thread.session.queue.length > 0 || live.pendingInterSession.length > 0) return true
    return live.thread.order.some((id) => isConversationEntry(live.thread.byId[id]))
  }

  /** Returns whether a `bot_main` record has real conversation content (live or persisted). */
  isNonEmptyBotMain(record: SessionRecord): boolean {
    if (record.origin !== 'bot_main') return false
    if (record.hasMessages) return true
    const live = this.live.get(record.id)
    if (live) {
      if (this.liveHasContent(live)) {
        record.hasMessages = true
        return true
      }
      return false
    }
    // Fallback for persisted records created before `hasMessages` was recorded.
    return (
      record.lastTurn !== undefined ||
      record.cache !== undefined ||
      (record.queue?.length ?? 0) > 0 ||
      (record.pendingInterSession?.length ?? 0) > 0 ||
      record.customTitle !== undefined ||
      record.titleSource === 'agent'
    )
  }

  /** Returns whether a local `bot_main` session (by ID) has real conversation content. */
  isBotMainNonEmpty(sessionId: string): boolean {
    const record = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    return record ? this.isNonEmptyBotMain(record) : false
  }

  /** Returns all local `bot_work` and `bot_main` records owned by the given Bot. */
  private botRecords(botId: string): SessionRecord[] {
    const seen = new Set<string>()
    const out: SessionRecord[] = []
    for (const record of [
      ...this.records.values(),
      ...[...this.live.values()].map((l) => l.record),
    ]) {
      if (seen.has(record.id)) continue
      if (
        record.bot?.botId === botId &&
        (record.origin === 'bot_work' || record.origin === 'bot_main')
      ) {
        seen.add(record.id)
        out.push(record)
      }
    }
    return out
  }

  /**
   * Detaches a `bot_main` session into a standalone project-less (`scratch`) user session so it
   * never references a deleted Bot's internal workspace or registers that folder as a project.
   */
  private async detachBotMainRecordToScratch(
    record: SessionRecord,
    options: { unarchive?: boolean } = {},
  ): Promise<void> {
    await this.settled(record.id)
    if (this.live.has(record.id)) {
      await this.closeAll([record], true)
    }
    if (!this.deps.scratch.contains(record.projectPath)) {
      record.projectPath = await this.deps.scratch.create()
    }
    delete record.projectOwner
    record.origin = 'user'
    delete record.bot
    if (options.unarchive) {
      delete record.archivedAt
      this.takeBackSubSessions(record)
    }
    this.saveRecord(record.id)
  }

  /**
   * Cleans up local sessions after a Bot moves to another home computer: old `bot_main` sessions
   * are permanently removed (never converted into regular sessions), while `bot_work` sessions
   * remain owned by the Bot with their `homeHostId` pointed at the new home computer.
   */
  async rebindBotSessionsHome(botId: string, hostId: string): Promise<string[]> {
    const deleted: string[] = []
    let workUpdated = false
    for (const record of this.botRecords(botId)) {
      if (record.origin === 'bot_work' && record.bot) {
        const nextBot: BotSessionRef = { ...record.bot, homeHostId: hostId }
        record.bot = nextBot
        workUpdated = true
        const live = this.live.get(record.id)
        if (live) {
          this.update(live, { bot: nextBot })
          this.touch(live.id)
        } else {
          this.touch(record.id)
        }
      } else if (record.origin === 'bot_main') {
        try {
          await this.delete(record.id)
          deleted.push(record.id)
        } catch {
          // Ignore sessions already gone during concurrent cleanup.
        }
      }
    }
    if (workUpdated) this.saveIndex()
    return deleted
  }

  /** Permanently deletes all local `bot_work` and `bot_main` sessions owned by a Bot. */
  async deleteBotSessions(botId: string): Promise<string[]> {
    const deleted: string[] = []
    for (const record of this.botRecords(botId)) {
      try {
        await this.delete(record.id)
        deleted.push(record.id)
      } catch {
        // Ignore sessions already gone during concurrent cleanup.
      }
    }
    return deleted
  }

  /**
   * Lets go of a deleted Bot's local sessions: its chats are removed, its work sessions in projects
   * become the user's own with their worktrees, and work in the Bot's own folder, which goes with
   * the Bot, is removed. Returns the removed ids.
   */
  async releaseBotSessions(botId: string, spaceDir: string): Promise<string[]> {
    const deleted: string[] = []
    const platform = this.deps.platform
    for (const record of this.botRecords(botId)) {
      const inSpace =
        samePath(record.projectPath, spaceDir, platform) ||
        isInside(record.projectPath, spaceDir, platform)
      if (record.origin === 'bot_work' && !inSpace) {
        this.detachSession(record.id)
        continue
      }
      try {
        await this.delete(record.id)
        deleted.push(record.id)
      } catch {
        // Ignore sessions already gone during concurrent cleanup.
      }
    }
    return deleted
  }

  /** A Bot's chats, oldest first, as turns, for an export of the Bot. */
  async botChatTurns(
    botId: string,
  ): Promise<{ title: string; createdAt: number; turns: RenderedTurn[] }[]> {
    const chats = this.botRecords(botId)
      .filter((record) => record.origin === 'bot_main' && this.isNonEmptyBotMain(record))
      .sort((a, b) => a.createdAt - b.createdAt)
    const out: { title: string; createdAt: number; turns: RenderedTurn[] }[] = []
    for (const record of chats) {
      const turns = await this.historyTurns(record.id).catch(() => null)
      if (!turns || turns.length === 0) continue
      out.push({
        title: record.customTitle ?? record.title ?? '',
        createdAt: record.createdAt,
        turns,
      })
    }
    return out
  }

  /** Permanently deletes a single local `bot_work` session when its owning Bot is deleted. */
  async deleteBotWorkSession(sessionId: string): Promise<void> {
    if (!this.has(sessionId)) return
    const record = this.recordOf(sessionId)
    if (record.origin !== 'bot_work') {
      throw invalidParams(t('session.botWork.notBotWork'))
    }
    await this.delete(sessionId)
  }

  /** True when `sessionId` is a Bot-owned work session (`origin: 'bot_work'`). */
  isBotWork(sessionId: string): boolean {
    return this.records.get(sessionId)?.origin === 'bot_work'
  }

  /** Rejects user-initiated mutations on Bot-owned work sessions. */
  assertUserWritable(sessionId: string): void {
    if (this.records.get(sessionId)?.origin === 'bot_work') {
      throw new HostError('restricted', t('session.botWork.readOnly'))
    }
  }

  /** Builds `FromSession` metadata for prompts initiated by a Bot inside its work session. */
  private botWorkFromSession(bot: BotSessionRef, level: BotGrantLevel = 'commands'): FromSession {
    const resolved = this.deps.botWorkFrom?.(bot.botId)
    if (resolved) return resolved
    const label = bot.botName || bot.botHandle || bot.botId
    return {
      sessionId: '',
      title: label,
      bot: {
        id: bot.botId,
        name: label,
        level,
      },
    }
  }

  /**
   * Stops a Bot work session if it is active, keeps it owned by the Bot, and creates a separate
   * user-owned session in the same project carrying its full conversation.
   */
  async copyBotWorkSession(sessionId: string): Promise<SessionSummary> {
    const sourceRecord = this.recordOf(sessionId)
    if (sourceRecord.origin !== 'bot_work') {
      throw invalidParams(t('session.botWork.notBotWork'))
    }
    await this.stopFromTool(sessionId, true)
    const source = await this.revive(sessionId)
    const sourceTitle = source.record.customTitle ?? source.thread.session.title
    const entries = threadEntries(source.thread)
      .filter((entry) => entry.kind !== 'subagent')
      .map((entry) => settled(entry))

    // Try native agent fork first when the source has a live ACP session id and the agent supports it.
    if (source.record.acpSessionId) {
      const runtime = await this.deps.agents.ensureReady(source.record.agentId).catch(() => null)
      if (runtime?.init.capabilities.forkSession) {
        try {
          await this.attachClosed(source)
          if (source.thread.session.status === 'ready') {
            return await this.copyBotWorkNative(source, runtime, entries, sourceTitle)
          }
        } catch (error) {
          this.deps.diagnostics.log(
            'warn',
            `Native fork failed while copying Bot work session ${sessionId}, falling back to carried copy: ${agentError(error).message}`,
          )
        }
      }
    }

    return this.copyBotWorkCarried(source, entries, sourceTitle)
  }

  private async copyBotWorkNative(
    source: Live,
    runtime: AgentRuntime,
    entries: ThreadEntry[],
    sourceTitle: string | null,
  ): Promise<SessionSummary> {
    const reading = Promise.all(
      [...storedBlobs(entries)].map((hash) => this.storedBlob(source.id, hash).catch(() => null)),
    )
    const copyId = randomUUID()
    const own = await this.forkWorktree(source.record, 'new')
    let setup
    try {
      setup = await runtime.connection.forkSession(
        source.record.acpSessionId,
        own?.path ?? workDir(source.record),
        await this.attachOptions(copyId, source.record, runtime),
      )
    } catch (error) {
      this.deps.mcp?.detached(copyId)
      if (own) void this.discardWorktree(source.record.projectPath, own)
      throw error
    }
    const blobs = (await reading).filter((blob) => blob !== null)
    const now = this.now()
    const record: SessionRecord = {
      ...source.record,
      ...(source.record.folders ? { folders: [...source.record.folders] } : {}),
      origin: 'user',
      id: copyId,
      acpSessionId: setup.sessionId,
      title: sourceTitle,
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      branch: own?.branch ?? null,
      ...(own ? { worktree: own } : {}),
    }
    if (own) delete record.folders
    else delete record.worktree
    for (const key of [
      'bot',
      'queue',
      'rewound',
      'carried',
      'pinnedAt',
      'archivedAt',
      'leftSubSessions',
      'routine',
      'task',
      'interrupted',
      'sessionAlwaysAllow',
    ] as const) {
      delete record[key]
    }
    if (sourceTitle === null) delete record.customTitle
    else record.customTitle = sourceTitle
    this.stampConfig(record)
    const live = this.makeLive(record, false, 'starting')
    live.unread = false
    live.used = true
    live.blobs = new Map(blobs.map((blob) => [blob.hash, blob]))
    const forkRefs = setup.refs ? new Map(Object.entries(setup.refs)) : null
    const forkedEntries =
      forkRefs && forkRefs.size > 0
        ? entries.map((entry) => {
            if (entry.kind !== 'user' || !entry.agentRef) return entry
            const ref = forkRefs.get(entry.agentRef)
            return ref ? { ...entry, agentRef: ref } : entry
          })
        : entries
    for (const entry of forkedEntries) live.counter = Math.max(live.counter, idNumber(entry.id))
    this.emit(
      live,
      forkedEntries.map((entry) => ({ op: 'entry.add', entry })),
    )
    this.update(live, {
      acpSessionId: setup.sessionId,
      config: source.thread.session.config,
      usage: source.thread.session.usage,
    })
    this.save(live)
    this.touch(live.id)
    if (own) this.prepareWorktree(record.projectPath, own)
    const carried = source.thread.session.config
    const carriedValues = agentValues(carried)
    const { connection } = runtime
    const gone = (): boolean => live.closing || this.live.get(live.id) !== live
    const config = await this.applyStartOptions(live, connection, carriedValues, {
      restore: true,
      from: mergeConfig(source.thread.session.config, setup.config),
      stop: () => gone() || connection.isClosed,
      resend: resentOnResume(record.agentId, carriedValues),
    })
    if (gone()) {
      await this.closeUnseen(live, runtime)
      if (!live.removing && this.has(live.id)) return this.summary(live.id)
      throw removedWhileStarting()
    }
    if (connection.isClosed) {
      this.update(live, { status: 'closed' })
    } else {
      this.attach(live, connection)
      this.update(live, { config, status: 'ready' })
    }
    this.persist(live)
    this.touch(live.id)
    return this.summary(live.id)
  }

  private async copyBotWorkCarried(
    source: Live,
    entries: ThreadEntry[],
    sourceTitle: string | null,
  ): Promise<SessionSummary> {
    const agentId = source.record.agentId
    this.deps.agents.assertEnabled(agentId)
    const blobs = (
      await Promise.all(
        [...storedBlobs(entries)].map((hash) => this.storedBlob(source.id, hash).catch(() => null)),
      )
    ).filter((blob) => blob !== null)
    const own = await this.forkWorktree(source.record, 'new').catch(() => undefined)
    const now = this.now()
    const ids = new Set(entries.map((entry) => entry.id))
    const record: SessionRecord = {
      ...source.record,
      ...(source.record.folders ? { folders: [...source.record.folders] } : {}),
      origin: 'user',
      id: randomUUID(),
      agentId,
      acpSessionId: '',
      title: sourceTitle,
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      branch: own?.branch ?? null,
      ...(own ? { worktree: own } : {}),
    }
    if (own) delete record.folders
    else delete record.worktree
    for (const key of [
      'bot',
      'queue',
      'rewound',
      'carried',
      'pinnedAt',
      'archivedAt',
      'leftSubSessions',
      'routine',
      'task',
      'configDir',
      'cache',
      'model',
      'config',
      'suggestRoute',
      'interrupted',
      'sessionAlwaysAllow',
    ] as const) {
      delete record[key]
    }
    if (sourceTitle === null) delete record.customTitle
    else record.customTitle = sourceTitle
    const earlier = (source.record.earlier ?? [])
      .filter((item) => ids.has(item.endedAt))
      .map((item) => ({ ...item, acpSessionId: '' }))
    if (earlier.length > 0) record.earlier = earlier
    else delete record.earlier
    const live = this.makeLive(record, false, 'starting')
    live.unread = false
    live.used = true
    live.blobs = new Map(blobs.map((blob) => [blob.hash, blob]))
    for (const entry of entries) live.counter = Math.max(live.counter, idNumber(entry.id))
    const entryId = this.nextId(live)
    record.carry = { entryId, fromTurn: 1 }
    this.emit(
      live,
      entries.map((entry): Patch => ({ op: 'entry.add', entry })),
    )
    this.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'takeover',
          id: entryId,
          agentId,
          turns: 0,
          omitted: 0,
          carried: '',
          after: agentEntryBefore(live.thread),
        },
      },
    ])
    this.update(live, {
      agentId,
      acpSessionId: '',
      config: this.deps.options?.get(agentId)?.config ?? [],
      usage: null,
      status: 'closed',
    })
    this.save(live)
    this.persist(live)
    this.touch(live.id)
    if (own) this.prepareWorktree(record.projectPath, own)
    return this.summary(live.id)
  }

  /** Inserts an escalated work-session request card into a Bot's main chat thread. */
  async addBotWorkRequestEntry(
    mainSessionId: string,
    draft: Omit<BotWorkRequestEntry, 'id' | 'after'>,
  ): Promise<string | null> {
    if (!this.records.has(mainSessionId)) return null
    const live = await this.revive(mainSessionId)
    const requestId = draft.permission?.requestId
    if (!requestId) return null
    const existing = live.workRequests.get(requestId)
    if (existing) return existing.entryId
    const entryId = this.nextId(live)
    const entry: BotWorkRequestEntry = {
      ...draft,
      id: entryId,
      after: agentEntryBefore(live.thread),
    }
    live.workRequests.set(requestId, {
      entryId,
      workSessionId: draft.workSessionId,
      permission: draft.permission!,
    })
    this.emit(live, [{ op: 'entry.add', entry }])
    this.touch(live.id)
    this.persist(live)
    this.updateBadge()
    const permission = draft.permission!
    const allow = permission.options.find((o) => o.kind === 'allow_once')
    const deny = permission.options.find((o) => o.kind === 'reject_once')
    const body =
      permission.questions && permission.questions.length > 0 && permission.questions[0]!.question
        ? permission.questions[0]!.question
        : draft.toolTitle || draft.workSessionTitle
    this.deps.events.attention(live.id, 'permission', this.titleOf(live), body, {
      id: requestId,
      ...(allow ? { allow: { optionId: allow.id, name: allow.name } } : {}),
      ...(allow && deny ? { deny: { optionId: deny.id, name: deny.name } } : {}),
    })
    return entryId
  }

  /** Settles an escalated work-session request card in a Bot's main chat thread. */
  settleBotWorkRequestEntry(
    mainSessionId: string,
    requestId: string,
    result: NonNullable<ToolEntry['permissionResult']>,
  ): boolean {
    const live = this.live.get(mainSessionId)
    const pending = live?.workRequests.get(requestId)
    if (!live || !pending) return false
    live.workRequests.delete(requestId)
    if (live.thread.byId[pending.entryId]) {
      this.emit(live, [
        {
          op: 'entry.update',
          id: pending.entryId,
          changes: { permission: null, permissionResult: result },
        },
      ])
    }
    this.touch(live.id)
    this.persist(live)
    this.updateBadge()
    return true
  }

  /** Answers a pending permission/question/plan/elicitation on a Bot work session on behalf of the Bot or escalated card. */
  async respondFromBot(
    sessionId: string,
    requestId: string,
    answer: BotWorkPermissionAnswer,
    device?: FromDevice,
  ): Promise<NonNullable<ToolEntry['permissionResult']>> {
    const live = this.live.get(sessionId)
    const toolEntryId = live?.permissions.get(requestId)?.toolEntryId ?? null
    await this.respond(sessionId, requestId, answer, device)
    const entry = toolEntryId ? this.live.get(sessionId)?.thread.byId[toolEntryId] : undefined
    if (entry?.kind === 'tool' && entry.permissionResult) return entry.permissionResult
    if ('optionId' in answer) {
      return {
        optionId: answer.optionId,
        kind: 'allow_once',
        ...(answer.note ? { note: answer.note } : {}),
      }
    }
    return 'cancelled'
  }

  /** Returns snapshots of all currently pending permission requests in a local Bot work session. */
  pendingWorkPermissions(sessionId: string): BotWorkPermissionSnapshot[] {
    const live = this.live.get(sessionId)
    if (!live || live.record.origin !== 'bot_work' || !live.record.bot) return []
    const out: BotWorkPermissionSnapshot[] = []
    for (const [requestId, pending] of live.permissions) {
      const entry = live.thread.byId[pending.toolEntryId]
      if (entry?.kind !== 'tool' || !entry.permission) continue
      const snapshot = this.buildBotWorkPermissionSnapshot(live, requestId, entry, entry.permission)
      if (snapshot) out.push(snapshot)
    }
    return out
  }

  /** Detaches a single Bot work session and promotes it to a regular user project session. */
  detachSession(sessionId: string): boolean {
    const record = this.records.get(sessionId)
    if (!record || record.origin !== 'bot_work') return false
    record.origin = 'user'
    delete record.bot
    const live = this.live.get(record.id)
    if (live) {
      live.routineScope = null
      live.routineMode = null
      this.update(live, { origin: 'user', bot: null })
      this.touch(live.id)
    } else {
      this.touch(record.id)
    }
    this.saveIndex()
    return true
  }

  /** Whether a session originated from an external/unattended Bot trigger (requires memory confirmation). */
  isExternalBotSession(sessionId: string): boolean {
    const record = this.records.get(sessionId)
    const kind = record?.bot?.sourceKind
    return kind === 'channel' || kind === 'routine' || kind === 'webhook'
  }

  /** Returns the owning Bot ID for either a Bot main session or a Bot work session. */
  botIdOfSession(sessionId: string): string | null {
    return this.records.get(sessionId)?.bot?.botId ?? null
  }

  /** The Bot a session belongs to, with its role and where its work came from. */
  botRefOf(sessionId: string): BotSessionRef | null {
    return this.records.get(sessionId)?.bot ?? null
  }

  /**
   * Whether `sessionId` is currently running a turn started by the user's own message in a
   * top-level user session or a Bot main chat (never a work session, routine, subagent, task,
   * report, Kettu internal prompt, or Bot-sent turn).
   */
  isUserMessageTurn(sessionId: string): boolean {
    const live = this.live.get(sessionId)
    if (!live || !live.userTurn) return false
    const { origin, parentId, startedBy } = live.record
    if (origin === 'bot_main') return true
    if (origin === 'user' && !parentId && !startedBy) return true
    return false
  }

  /** Plain-text excerpt of the current turn's user message, used for Bot creation provenance. */
  currentTurnPromptSnippet(sessionId: string): string | null {
    const content = this.live.get(sessionId)?.turn?.content
    if (!content || content.length === 0) return null
    const text = content
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
    return text.length > 0 ? text.slice(0, 240) : null
  }

  /** Display title of a session if recorded, or null. */
  sessionTitle(sessionId: string): string | null {
    const title = this.records.get(sessionId)?.title?.trim()
    return title ? title : null
  }

  /** Counts local work sessions currently owned by the given Bot. */
  countBotWorkSessions(botId: string): number {
    let count = 0
    for (const record of this.botRecords(botId)) {
      if (record.origin === 'bot_work') count++
    }
    return count
  }

  /** Counts local non-empty main conversations (current and archived) owned by the given Bot. */
  countBotMainSessions(botId: string): number {
    let count = 0
    for (const record of this.botRecords(botId)) {
      if (record.origin === 'bot_main' && this.isNonEmptyBotMain(record)) count++
    }
    return count
  }

  /** Counts all local historical sessions (work + non-empty main) owned by the given Bot. */
  countBotSessions(botId: string): number {
    return this.countBotWorkSessions(botId) + this.countBotMainSessions(botId)
  }

  /** Whether any Bot work session on this host is working now. */
  hasWorkingBotWork(): boolean {
    for (const live of this.live.values()) {
      if (live.record.origin !== 'bot_work') continue
      if (isWorkingSessionStatus(live.thread.session.status)) return true
    }
    return false
  }

  /** Returns whether a local session currently has an active turn running. */
  isSessionWorking(sessionId: string): boolean {
    const live = this.live.get(sessionId)
    if (!live) return false
    return isWorkingSessionStatus(live.thread.session.status)
  }

  /**
   * Counts listed live sessions currently working on this host using the same definition as
   * remote `BotHostTarget.load.workingSessions` (excluding prepared, routine, and task sessions).
   */
  countWorkingSessions(): number {
    let count = 0
    for (const live of this.live.values()) {
      if (live.prepared) continue
      if (live.record.origin === 'routine' || live.record.origin === 'task') continue
      if (isWorkingSessionStatus(live.thread.session.status)) count++
    }
    return count
  }

  /**
   * The agent asked the user to do a step on the session's page: the thread shows it, waiting, and
   * the session waits as for a permission. A call made again for the same step adds nothing.
   */
  controlAsked(
    sessionId: string,
    step: { surface: ControlSurface; step: ControlStep; target: string | null; reason: string },
  ): void {
    const live = this.live.get(sessionId)
    if (!live || live.ask) return
    const entry: ControlAskEntry = {
      kind: 'control_ask',
      id: this.nextId(live),
      ...step,
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.ask = { entryId: entry.id, answer: null }
    this.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.update(live, { status: 'awaiting_permission' })
    this.touch(live.id)
    this.updateBadge()
    this.deps.events.attention(
      live.id,
      'permission',
      this.titleOf(live),
      step.target === null
        ? t('attention.controlAsk.nowhere')
        : t(`attention.controlAsk.${step.step}`, { target: step.target }),
      { id: entry.id },
    )
  }

  /**
   * The step ended, with the outcome its call returned or with the turn: the card takes it, labelled
   * with the device that answered it first, if one did.
   */
  controlAskSettled(sessionId: string, outcome: ControlOutcome | 'ended'): void {
    const live = this.live.get(sessionId)
    const ask = live?.ask
    if (!live || !ask) return
    live.ask = null
    const device = outcome !== 'ended' && ask.answer?.outcome === outcome ? ask.answer.device : null
    if (live.thread.byId[ask.entryId]?.kind === 'control_ask') {
      this.emit(live, [
        {
          op: 'entry.update',
          id: ask.entryId,
          changes: { outcome, ...(device ? { device } : {}) },
        },
      ])
    }
    this.stopWaiting(live)
    this.touch(live.id)
    this.updateBadge()
  }

  /**
   * A window's or a device's Done or Skip on a step's card. The first one counts and goes to the
   * page, whose waiting call then settles the card; a later one hears where the first was given.
   */
  answerControlAsk(
    sessionId: string,
    entryId: string,
    outcome: ControlOutcome,
    device?: FromDevice,
  ): void {
    this.recordOf(sessionId)
    const ask = this.live.get(sessionId)?.ask
    if (!ask || ask.entryId !== entryId) throw notFound(t('session.waiting.step.gone'))
    if (ask.answer) {
      throw new HostError('not_found', t('session.waiting.step.answered'), {
        reason: ALREADY_ANSWERED,
        device: ask.answer.device,
      })
    }
    ask.answer = { outcome, device: device ?? null }
  }

  /** The user handed a surface back after taking it over: the thread says for how long. */
  controlHandedBack(sessionId: string, surface: ControlSurface, durationMs: number): void {
    this.controlNote(sessionId, surface, { event: 'handed_back', durationMs })
  }

  /** The user's own click or key in the app the agent used took it over: the thread says so. */
  controlPaused(sessionId: string, surface: ControlSurface, app: string): void {
    this.controlNote(sessionId, surface, { event: 'paused', app })
  }

  private controlNote(
    sessionId: string,
    surface: ControlSurface,
    note:
      | { event: 'handed_back'; durationMs: number }
      | { event: 'paused'; app: string }
      | { event: 'used'; name: string },
  ): void {
    const live = this.live.get(sessionId)
    if (!live) return
    const entry: ControlNoteEntry = {
      kind: 'control_note',
      id: this.nextId(live),
      surface,
      after: agentEntryBefore(live.thread),
      ...note,
    }
    this.emit(live, [{ op: 'entry.add', entry }])
    this.touch(live.id)
  }

  /**
   * A window's or a device's answer to a new origin's card. The first one counts and goes to the
   * page that asked, whose wait then settles the card; a later one hears where the first was given.
   */
  answerOrigin(
    sessionId: string,
    entryId: string,
    decision: BrowserOriginDecision,
    device?: FromDevice,
  ): OriginTarget {
    this.recordOf(sessionId)
    const live = this.live.get(sessionId)
    const key = live && [...live.origins].find(([, id]) => id === entryId)?.[0]
    const waiting = key === undefined ? undefined : this.originRequests.get(key)
    const first = waiting?.answer
    if (live && (first || live.originsAnswered.has(entryId))) {
      throw new HostError('not_found', t('session.waiting.origin.answered'), {
        reason: ALREADY_ANSWERED,
        device: first ? first.device : (live.originsAnswered.get(entryId) ?? null),
      })
    }
    if (!waiting) throw notFound(t('session.waiting.origin.gone'))
    waiting.answer = { decision, device: device ?? null }
    return { owner: waiting.owner, requestId: waiting.requestId }
  }

  /**
   * 判断当前会话回合是否允许使用 Computer use，返回 null 表示放行：
   * 允许本机窗口、已配对远程设备及跨会话/跨主机调度发起的回合，仅拦截无活跃回合或外部不可信渠道触发的隔离会话。
   */
  computerRefusal(sessionId: string): string | null {
    const live = this.live.get(sessionId)
    if (!live?.turn) return 'Computer use works only during a turn the user sent.'
    if (this.isExternalBotSession(sessionId)) {
      return 'Computer use is not allowed in sessions triggered by external untrusted channels.'
    }
    return null
  }

  /** The session took or released the computer, or moved to another app: its bar shows it. */
  computerUsing(sessionId: string, view: ComputerUseView | null): void {
    const live = this.live.get(sessionId)
    if (!live) return
    this.update(live, { computer: view })
  }

  /**
   * An agent wants to use an app for the first time in the session, which waits for the user in
   * its thread and marks the session as waiting, as a permission request does.
   */
  computerAppAsked(sessionId: string, requestId: number, app: ComputerApp): void {
    const live = this.live.get(sessionId)
    if (!live || this.appRequests.has(requestId)) return
    const entry: ComputerAppEntry = {
      kind: 'computer_app',
      id: this.nextId(live),
      requestId,
      appId: app.id,
      appName: app.name,
      decision: null,
      after: agentEntryBefore(live.thread),
    }
    live.apps.set(requestId, entry.id)
    this.appRequests.set(requestId, { sessionId, entryId: entry.id, answer: null })
    this.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.update(live, { status: 'awaiting_permission' })
    this.touch(live.id)
    this.updateBadge()
    this.deps.events.attention(
      live.id,
      'permission',
      this.titleOf(live),
      t('attention.computerApp', { app: app.name }),
      { id: entry.id },
    )
  }

  /** The wait ended, so the card takes the answer, labelled with the device that gave it. */
  computerAppSettled(requestId: number, decision: ComputerAppAnswer): void {
    const waiting = this.appRequests.get(requestId)
    if (!waiting) return
    this.appRequests.delete(requestId)
    const live = this.live.get(waiting.sessionId)
    if (!live) return
    live.apps.delete(requestId)
    const device =
      decision !== 'timeout' && waiting.answer?.decision === decision ? waiting.answer.device : null
    if (decision !== 'timeout') {
      live.appsAnswered.set(waiting.entryId, device)
      if (live.appsAnswered.size > ANSWERS_KEPT) {
        live.appsAnswered.delete(live.appsAnswered.keys().next().value!)
      }
    }
    const entry = live.thread.byId[waiting.entryId]
    if (entry?.kind === 'computer_app') {
      this.emit(live, [
        {
          op: 'entry.update',
          id: waiting.entryId,
          changes: { decision, ...(device ? { device } : {}) },
        },
      ])
    }
    this.stopWaiting(live)
    this.touch(live.id)
    this.updateBadge()
  }

  /**
   * A window's or a device's answer to a first use of an app. The first one counts and goes to the
   * call that asked, whose wait then settles the card; a later one hears where the first was given.
   */
  answerComputerApp(
    sessionId: string,
    entryId: string,
    decision: ComputerAppDecision,
    device?: FromDevice,
  ): number {
    this.recordOf(sessionId)
    const live = this.live.get(sessionId)
    const requestId = live && [...live.apps].find(([, id]) => id === entryId)?.[0]
    const waiting = requestId === undefined ? undefined : this.appRequests.get(requestId)
    const first = waiting?.answer
    if (live && (first || live.appsAnswered.has(entryId))) {
      throw new HostError('not_found', t('session.waiting.app.answered'), {
        reason: ALREADY_ANSWERED,
        device: first ? first.device : (live.appsAnswered.get(entryId) ?? null),
      })
    }
    if (!waiting || requestId === undefined) throw notFound(t('session.waiting.app.gone'))
    waiting.answer = { decision, device: device ?? null }
    return requestId
  }

  /**
   * An agent's call found computer use off or a permission missing: the setup waits in its thread
   * and marks the session as waiting, as a permission request does.
   */
  computerSetupAsked(sessionId: string, requestId: number, steps: ComputerSetupStep[]): void {
    const live = this.live.get(sessionId)
    if (!live || this.setupRequests.has(requestId)) return
    const entry: ComputerSetupEntry = {
      kind: 'computer_setup',
      id: this.nextId(live),
      requestId,
      steps,
      done: [],
      outcome: null,
      after: agentEntryBefore(live.thread),
    }
    live.setups.set(requestId, entry.id)
    this.setupRequests.set(requestId, { sessionId, entryId: entry.id, declinedBy: null })
    this.emit(live, [{ op: 'entry.add', entry }])
    const status = live.thread.session.status
    if (status === 'running' || status === 'ready')
      this.update(live, { status: 'awaiting_permission' })
    this.touch(live.id)
    this.updateBadge()
    this.deps.events.attention(
      live.id,
      'permission',
      this.titleOf(live),
      t('attention.computerSetup'),
      { id: entry.id },
    )
  }

  /** Steps of a waiting setup were done: its card moves on to the next. */
  computerSetupDone(requestId: number, done: ComputerSetupStep[]): void {
    const waiting = this.setupRequests.get(requestId)
    const live = waiting && this.live.get(waiting.sessionId)
    if (!waiting || !live || live.thread.byId[waiting.entryId]?.kind !== 'computer_setup') return
    this.emit(live, [{ op: 'entry.update', id: waiting.entryId, changes: { done } }])
  }

  /** The setup ended: the card shows how, with the device that said Not now. */
  computerSetupSettled(requestId: number, outcome: ComputerSetupOutcome): void {
    const waiting = this.setupRequests.get(requestId)
    if (!waiting) return
    this.setupRequests.delete(requestId)
    const live = this.live.get(waiting.sessionId)
    if (!live) return
    live.setups.delete(requestId)
    const device = outcome === 'declined' ? waiting.declinedBy : null
    const entry = live.thread.byId[waiting.entryId]
    if (entry?.kind === 'computer_setup') {
      this.emit(live, [
        {
          op: 'entry.update',
          id: waiting.entryId,
          changes: { outcome, ...(device ? { device } : {}) },
        },
      ])
    }
    this.stopWaiting(live)
    this.touch(live.id)
    this.updateBadge()
  }

  /** Not now from a window or a device: the id of the setup the service is to end. */
  declineComputerSetup(sessionId: string, entryId: string, device?: FromDevice): number {
    this.recordOf(sessionId)
    const live = this.live.get(sessionId)
    const requestId = live && [...live.setups].find(([, id]) => id === entryId)?.[0]
    const waiting = requestId === undefined ? undefined : this.setupRequests.get(requestId)
    if (!waiting || requestId === undefined) throw notFound(t('session.waiting.setup.gone'))
    waiting.declinedBy = device ?? null
    return requestId
  }

  /** The user pressed Stop using: the thread says the turn no longer uses the computer. */
  computerStopped(sessionId: string): void {
    const live = this.live.get(sessionId)
    if (!live) return
    this.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.nextId(live),
          severity: 'info',
          title: t('notice.computerStopped.title'),
          description: t('notice.computerStopped.description'),
          after: agentEntryBefore(live.thread),
        },
      },
    ])
  }

  /** A replay ended: the kept entries it never came back to go at its end. */
  private restoreKept(live: Live): void {
    const { keeper } = live
    live.replayPlanItems = null
    if (!keeper) return
    live.keeper = null
    this.emit(
      live,
      keeper.rest().map((entry) => ({ op: 'entry.add', entry })),
    )
  }

  /** Notes what a patch changed for the next checkpoint. */
  private track(live: Live, patch: Patch): void {
    switch (patch.op) {
      case 'entry.add':
        if (!live.positions.has(patch.entry.id)) live.positions.set(patch.entry.id, live.nextPos++)
        live.dirty.add(patch.entry.id)
        live.emptyReplay = false
        break
      case 'entry.appendText':
      case 'entry.appendOutput':
      case 'entry.update':
        live.dirty.add(patch.id)
        break
      case 'session.update':
        if (changesStored(patch.changes)) live.sessionDirty = true
        if ('lastRequest' in patch.changes) {
          const next = patch.changes.lastRequest
          if (next === null || next === undefined) live.lastCompletedRequest = null
          else if (next.output !== null) live.lastCompletedRequest = next
        }
        break
      case 'thread.reset':
        live.positions.clear()
        live.nextPos = 0
        live.dirty.clear()
        live.rewrite = true
        break
      case 'thread.truncate':
        // The cut entries keep their positions in `setAside`; the next ones are numbered after them.
        for (const id of [...live.positions.keys()]) {
          if (id in live.thread.byId) continue
          live.positions.delete(id)
          live.dirty.delete(id)
        }
        break
    }
  }

  private update(live: Live, changes: Partial<SessionView>): void {
    if (changes.error) live.errorSeen = this.inFront(live.id)
    let next = changes
    if (
      changes.status === 'awaiting_permission' &&
      live.thread.session.waitingBackground &&
      !('waitingBackground' in changes)
    ) {
      const now = this.now()
      if (live.turn && !live.turn.ended) {
        live.turn.segmentStartedAt = now
        live.turn.settledByWait = false
        live.turn.waitingTurnEndId = null
        live.turn.hadOutput = false
      }
      next = {
        ...changes,
        waitingBackground: false,
        ...(!('turnStartedAt' in changes) && live.turn && !live.turn.ended
          ? {
              turnStartedAt: now,
              turnStartUsed: knownUsed(live.thread.session.usage),
            }
          : {}),
      }
    }
    this.emit(live, [{ op: 'session.update', changes: next }])
    if ('status' in next) this.refreshRelease(live)
    else if ('background' in next || 'waitingBackground' in next) {
      this.deps.agents.sessionActivityChanged?.(live.record.agentId)
    }
    // New session shows a prepared session through its summary, not its patches.
    if (live.prepared && ('config' in next || 'status' in next)) this.touch(live.id)
  }

  private scheduleFlush(live: Live): void {
    if (live.timer || live.queue.length === 0) return
    const wait = Math.max(0, live.lastFlushAt + this.timings.flushMs - this.now())
    live.timer = setTimeout(() => {
      live.timer = null
      this.flushPatches(live)
    }, wait)
  }

  /** Every flush is one batch with the next `seq`, whether or not a port watches. */
  private flushPatches(live: Live): void {
    if (live.timer) {
      clearTimeout(live.timer)
      live.timer = null
    }
    if (live.queue.length === 0) return
    const patches = coalescePatches(live.queue)
    live.queue = []
    live.seq++
    live.lastFlushAt = this.now()
    const ports = this.watchers.get(live.id)
    if (ports && ports.size > 0) {
      const batch: PatchBatch = { sessionId: live.id, seq: live.seq, patches }
      let cachedLegacy: PatchBatch | null = null
      const legacy = patches.some((patch) => patch.op === 'entry.appendOutput')
        ? () => (cachedLegacy ??= this.downgradeOutputPatches(live, batch))
        : undefined
      this.deps.events.patches(batch, [...ports], legacy)
    }
  }

  /** 将批次内的 `entry.appendOutput` 透明降级为当前完整内容的 `entry.update`，兼容未协商新能力的旧设备。 */
  private downgradeOutputPatches(live: Live, batch: PatchBatch): PatchBatch {
    const downgraded: Patch[] = []
    for (const patch of batch.patches) {
      if (patch.op !== 'entry.appendOutput') {
        downgraded.push(patch)
        continue
      }
      const entry = live.thread.byId[patch.id]
      if (entry?.kind !== 'tool') continue
      downgraded.push({
        op: 'entry.update',
        id: patch.id,
        changes: { content: stripToolOutputMeta(entry.content) },
      })
    }
    return { ...batch, patches: coalescePatches(downgraded) }
  }

  private nextId(live: Live, prefix = 'e'): string {
    return `${prefix}:${++live.counter}`
  }

  // Checkpoints: each session's thread goes to the thread store, so it opens without its agent.

  private hasChanges(live: Live): boolean {
    return (
      live.rewrite ||
      live.sessionDirty ||
      live.dirty.size > 0 ||
      live.blobs.size > 0 ||
      live.cutAt !== null ||
      live.setAsideDirty
    )
  }

  private scheduleCheckpoint(live: Live): void {
    if (live.checkpointTimer || !this.deps.threads || this.stopped || live.replaying) return
    if (!live.saved || live.partial || (live.emptyReplay && live.thread.order.length === 0)) return
    if (!this.hasChanges(live)) return
    const wait = Math.max(this.timings.checkpointMs, live.retryAt - this.now())
    live.checkpointTimer = setTimeout(() => {
      live.checkpointTimer = null
      this.checkpoint(live)
    }, wait)
  }

  /**
   * Writes what changed since the last checkpoint. The store answers in order, so a later read
   * sees it. After a write that failed, the next waits, longer after each failure, unless it is
   * the last before the session leaves memory (`final`).
   */
  private checkpoint(live: Live, options: { afterShutdown?: boolean; final?: boolean } = {}): void {
    const afterShutdown = options.afterShutdown ?? false
    const final = options.final ?? afterShutdown
    if (live.checkpointTimer) {
      clearTimeout(live.checkpointTimer)
      live.checkpointTimer = null
    }
    const store = this.deps.threads
    if (
      !store ||
      (this.stopped && !afterShutdown) ||
      live.replaying ||
      live.partial ||
      (live.emptyReplay && live.thread.order.length === 0) ||
      !live.saved
    ) {
      return
    }
    if (!live.record.acpSessionId || !this.hasChanges(live)) return
    if (!final && live.retryAt > this.now()) {
      this.scheduleCheckpoint(live)
      return
    }
    const replace = live.rewrite
    const entries: PositionedEntry[] = []
    for (const id of replace ? live.thread.order : live.dirty) {
      const entry = live.thread.byId[id]
      const pos = live.positions.get(id)
      if (entry && pos !== undefined) entries.push({ pos, entry })
    }
    const blobs = [...live.blobs.values()]
    const change: ThreadWrite = {
      head: { agentId: live.record.agentId, acpSessionId: live.record.acpSessionId },
      entries,
      ...(replace ||
      live.sessionDirty ||
      (final &&
        live.thread.session.config.length > 0 &&
        !isSyntheticOnlyConfig(live.thread.session.config))
        ? { session: storedSession(live.thread.session, live.lastCompletedRequest) }
        : {}),
      ...(replace ? { replace: true } : {}),
      ...(blobs.length > 0 ? { blobs } : {}),
      ...(!replace && live.cutAt !== null ? { cut: live.cutAt } : {}),
      ...(replace || live.setAsideDirty ? { setAside: live.setAside ?? [] } : {}),
    }
    live.dirty = new Set()
    live.sessionDirty = false
    live.rewrite = false
    live.blobs = new Map()
    live.cutAt = null
    live.setAsideDirty = false
    const write = ++live.writes
    const pending = store.write(live.id, change).then(
      () => {
        live.writeFailures = 0
        live.retryAt = 0
        this.noteDiskWriteSucceeded(`threads:${live.id}`, live.id)
        return true
      },
      (error: unknown) => {
        this.writeFailed(live, change, write, error)
        return false
      },
    )
    live.lastWrite = pending
  }

  /**
   * A write changes nothing when it fails, so the next one takes its entries again, or the whole
   * thread when another write went after it, which may have stored entries placed by its.
   */
  private writeFailed(live: Live, change: ThreadWrite, write: number, error: unknown): void {
    const code = error instanceof ThreadStoreError ? error.code : null
    // A cut or the set-aside entries go again with the whole thread, which carries both.
    const edit = change.cut !== undefined || change.setAside !== undefined
    if (
      change.replace ||
      edit ||
      write !== live.writes ||
      code === 'conflict' ||
      code === 'corrupt'
    ) {
      live.rewrite = true
    } else {
      for (const { entry } of change.entries) live.dirty.add(entry.id)
      if (change.session) live.sessionDirty = true
    }
    // Kept for the next write, which takes only the bytes it is handed.
    for (const blob of change.blobs ?? []) {
      if (!live.blobs.has(blob.hash)) live.blobs.set(blob.hash, blob)
    }
    live.writeFailures++
    const wait = Math.min(this.timings.checkpointMs * 2 ** live.writeFailures, MAX_RETRY_MS)
    live.retryAt = this.now() + wait
    this.deps.diagnostics.log(
      'warn',
      `Could not store the thread of session ${live.id}; trying again in ${Math.round(wait / 1000)} s: ${(error as Error).message}`,
    )
    if (this.live.get(live.id) !== live) return
    if (code === 'full' || isDiskFullError(error)) {
      this.reportDiskFull(`threads:${live.id}`, live.id)
    }
    this.scheduleCheckpoint(live)
  }

  /** Whether any host state file or thread write is currently failing with ENOSPC / disk full. */
  get isDiskFull(): boolean {
    return this.fullSources.size > 0
  }

  /**
   * Surfaces the disk-full notice when any state file (sessions.json, agent-processes.json,
   * threads.db, etc.) fails with ENOSPC, deduplicated per session and throttled for attention alerts.
   */
  reportDiskFull(source: string, sessionId?: string): void {
    this.fullSources.add(source)
    if (this.stopped) return
    const title = t('notice.diskFull.title')
    const description = t('notice.diskFull.description')
    const targets = this.diskFullTargets(sessionId)
    const notified: Live[] = []
    for (const live of targets) {
      if (live.fullNoticed) continue
      live.fullNoticed = true
      this.emit(live, [
        {
          op: 'entry.add',
          entry: {
            kind: 'notice',
            id: this.nextId(live),
            severity: 'error',
            title,
            description,
            after: agentEntryBefore(live.thread),
          },
        },
      ])
      notified.push(live)
    }
    const now = this.now()
    const canAttend =
      this.diskFullAttentionAt === 0 ||
      now - this.diskFullAttentionAt >= this.timings.diskFullCooldownMs
    if (!canAttend) return
    if (notified.length > 0) {
      this.diskFullAttentionAt = now
      const primary = notified[0]!
      this.deps.events.attention(primary.id, 'error', this.titleOf(primary), title)
      return
    }
    // Even if every session is currently closed (e.g. just dropped after an agent crash), still
    // raise a throttled attention alert on a shown or recent session so ENOSPC is never silent.
    if (targets.length === 0) {
      const fallback = this.diskFullFallbackRecord(sessionId)
      if (fallback) {
        this.diskFullAttentionAt = now
        const label =
          fallback.customTitle ?? fallback.title ?? this.deps.agents.name(fallback.agentId)
        this.deps.events.attention(fallback.id, 'error', label, title)
      }
    }
  }

  private diskFullFallbackRecord(sessionId?: string): SessionRecord | null {
    if (sessionId) {
      const record = this.records.get(sessionId)
      return record && record.origin !== 'subagent' ? record : null
    }
    for (const shown of this.shown.values()) {
      for (const id of shown) {
        const record = this.records.get(id)
        if (record && record.origin !== 'subagent') return record
      }
    }
    let latest: SessionRecord | null = null
    for (const record of this.records.values()) {
      if (record.origin === 'subagent') continue
      if (!latest || record.updatedAt > latest.updatedAt) latest = record
    }
    return latest
  }

  /** Clears a source from the active disk-full set; resets notice gates once all failing sources recover. */
  noteDiskWriteSucceeded(source: string, sessionId?: string): void {
    const hadFull = this.fullSources.delete(source)
    if (this.fullSources.size > 0) return
    if (!hadFull && sessionId) {
      const live = this.live.get(sessionId)
      if (live) live.fullNoticed = false
      return
    }
    if (!hadFull) return
    this.diskFullAttentionAt = 0
    for (const live of this.live.values()) live.fullNoticed = false
  }

  private diskFullTargets(sessionId?: string): Live[] {
    if (sessionId) {
      const live = this.live.get(sessionId)
      return live && !live.prepared && !live.closing ? [live] : []
    }
    const candidates = [...this.live.values()].filter(
      (live) => !live.prepared && !live.closing && live.record.origin !== 'subagent',
    )
    if (candidates.length === 0) return []
    const active = candidates.filter(
      (live) => this.inFront(live.id) || (live.turn !== null && !live.turn.ended),
    )
    if (active.length > 0) return active
    candidates.sort((a, b) => b.record.updatedAt - a.record.updatedAt)
    return [candidates[0]!]
  }

  // Snapshots and pages: a session's view with the latest page of its thread, from memory while
  // it is live and from the thread store otherwise.

  /** The stored thread's page, or null when there is none for the session's current ACP session. */
  private async readPage(
    record: SessionRecord,
    read: (store: ThreadStore) => Promise<ThreadPage | null>,
  ): Promise<ThreadPage | null> {
    const store = this.deps.threads
    if (!store || !record.acpSessionId) return null
    let page: ThreadPage | null
    try {
      page = await read(store)
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not read the thread of session ${record.id}: ${(error as Error).message}`,
      )
      return null
    }
    if (!page || !this.isCurrent(record, page.head)) return null
    const split = splitLinks(page.entries)
    const entries = sanitizeEntries(split ?? page.entries)
    return {
      ...page,
      ...(entries !== page.entries ? { entries } : {}),
      session: {
        ...page.session,
        config: this.deps.agents.restoreConfig(record.agentId, page.session.config, record),
      },
    }
  }

  private async readThread(record: SessionRecord): Promise<StoredThread | null> {
    const store = this.deps.threads
    if (!store || !record.acpSessionId) return null
    let thread: StoredThread | null
    try {
      thread = await store.load(record.id)
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not read the thread of session ${record.id}: ${(error as Error).message}`,
      )
      return null
    }
    if (!thread || !this.isCurrent(record, thread.head)) return null
    const entries = sanitizePositioned(thread.entries)
    const setAside = sanitizePositioned(thread.setAside)
    const sanitized =
      entries === thread.entries && setAside === thread.setAside
        ? thread
        : { ...thread, entries, setAside }
    return await this.hydrateStoredThread(record.id, sanitized)
  }

  /**
   * Fills missing `turn_end.usage` on legacy stored entries using one prefix query against the
   * usage database; returns the input unchanged with zero I/O when all turns already carry usage.
   */
  private async hydrateTurnEntries(
    sessionId: string,
    entries: ThreadEntry[],
  ): Promise<ThreadEntry[]> {
    const reader = this.deps.usage?.sessionTurnUsage
    if (!reader) return entries
    const hasLegacy = entries.some(
      (entry) => entry.kind === 'turn_end' && entry.usage === undefined,
    )
    if (!hasLegacy) return entries
    const byTurn = await reader(sessionId).catch(() => ({}) as Record<string, TurnUsage>)
    if (Object.keys(byTurn).length === 0) return entries
    let changed = false
    const next = entries.map((entry) => {
      if (entry.kind !== 'turn_end' || entry.usage !== undefined) return entry
      const usage = byTurn[entry.id]
      if (!usage) return entry
      changed = true
      return { ...entry, usage }
    })
    return changed ? next : entries
  }

  private async hydrateStoredThread(
    sessionId: string,
    thread: StoredThread,
  ): Promise<StoredThread> {
    const reader = this.deps.usage?.sessionTurnUsage
    if (!reader) return thread
    const hasLegacy = thread.entries.some(
      (item) => item.entry.kind === 'turn_end' && item.entry.usage === undefined,
    )
    if (!hasLegacy) return thread
    const byTurn = await reader(sessionId).catch(() => ({}) as Record<string, TurnUsage>)
    if (Object.keys(byTurn).length === 0) return thread
    let changed = false
    const entries = thread.entries.map((item) => {
      if (item.entry.kind !== 'turn_end' || item.entry.usage !== undefined) return item
      const usage = byTurn[item.entry.id]
      if (!usage) return item
      changed = true
      return { ...item, entry: { ...item.entry, usage } }
    })
    return changed ? { ...thread, entries } : thread
  }

  private async hydratePage(
    sessionId: string,
    page: ThreadPage | null,
  ): Promise<ThreadPage | null> {
    if (!page) return null
    const entries = await this.hydrateTurnEntries(sessionId, page.entries)
    return entries === page.entries ? page : { ...page, entries }
  }

  /** A thread stored for another ACP session is out of date: the agent's history replaces it. */
  private isCurrent(record: SessionRecord, head: StoredThread['head']): boolean {
    return head.agentId === record.agentId && head.acpSessionId === record.acpSessionId
  }

  /** `images`: `inline` for a client that reads only the bytes of the images the thread holds. */
  async snapshot(
    sessionId: string,
    from?: number,
    images: ImageMode = 'refs',
  ): Promise<SessionSnapshot> {
    const live = this.live.get(sessionId)
    if (live) return this.withBytes(live, images, () => this.liveSnapshot(live, from))
    const record = this.recordOf(sessionId)
    const page = await this.readPage(record, (store) =>
      from === undefined
        ? store.page(sessionId, null, null, images)
        : store.tail(sessionId, from, images),
    )
    // It went live, or away, while the page was read.
    if (this.live.has(sessionId) || !this.has(sessionId)) {
      return this.snapshot(sessionId, from, images)
    }
    return this.storedSnapshot(record, await this.hydratePage(sessionId, page))
  }

  /**
   * What `take` reads of a live session: as it is, or with the bytes of the stored images it
   * holds, which are read first, so `take` still reads it at once, in step with its patches.
   */
  private async withBytes<T extends { entries: ThreadEntry[] }>(
    live: Live,
    images: ImageMode,
    take: () => T,
  ): Promise<T> {
    if (images === 'refs') return take()
    const bytes = new Map<string, string | null>()
    for (;;) {
      const missing = [...imageBlobs(take().entries)].filter((hash) => !bytes.has(hash))
      if (missing.length === 0) break
      await Promise.all(
        missing.map(async (hash) => {
          const blob = await this.storedBlob(live.id, hash).catch(() => null)
          bytes.set(hash, blob ? Buffer.from(blob.data).toString('base64') : null)
        }),
      )
    }
    const taken = take()
    return { ...taken, entries: taken.entries.map((entry) => withImageBytes(entry, bytes)) }
  }

  private liveSnapshot(live: Live, from: number | undefined): SessionSnapshot {
    this.flushPatches(live)
    const { order, byId } = live.thread
    const start =
      from === undefined ? pageStart(order, byId, order.length) : this.indexAt(live, from)
    return {
      session: live.thread.session,
      entries: order.slice(start).map((id) => stripLegacyBotContextFromEntry(byId[id]!)),
      seq: live.seq,
      older: start > 0 ? this.posAt(live, start) : null,
      plan: this.planBefore(live, start),
    }
  }

  /** The view of a session that is not live, with its stored page; empty without one. */
  private storedSnapshot(record: SessionRecord, page: ThreadPage | null): SessionSnapshot {
    const view = this.closedView(record)
    // 离线只读展示历史子代理时，还原已落盘的结束原因与描述，但禁用取消按钮。
    const subagent =
      record.origin === 'subagent' && page?.session.subagent
        ? { ...page.session.subagent, canCancel: false }
        : view.subagent
    return {
      session: page
        ? {
            ...view,
            config: page.session.config,
            commands: page.session.commands,
            usage: page.session.usage,
            subagent,
            ...storedContext(page.session.context),
            ...storedSide(view, page.session.sideChat),
            ...storedMetrics(page.session.speed, page.session.lastRequest),
          }
        : view,
      entries: page ? page.entries.map(settled) : [],
      seq: this.seqs.get(record.id) ?? 0,
      older: page?.older ?? null,
      plan: page?.plan ?? null,
    }
  }

  /** The index of the first entry at or after a position. */
  private indexAt(live: Live, pos: number): number {
    const { order } = live.thread
    let low = 0
    let high = order.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (live.positions.get(order[mid]!)! < pos) low = mid + 1
      else high = mid
    }
    return low
  }

  private posAt(live: Live, index: number): number {
    const id = live.thread.order[index]
    return id === undefined ? live.nextPos : live.positions.get(id)!
  }

  /** The latest plan, when it lies before the index `start`. */
  private planBefore(live: Live, start: number): PlanEntry | null {
    const { order, byId } = live.thread
    for (let i = order.length - 1; i >= 0; i--) {
      const entry = byId[order[i]!]
      if (entry?.kind === 'plan') return i < start ? entry : null
    }
    return null
  }

  /**
   * The page before the position `before`, for a renderer scrolling back through the thread; with
   * `from`, everything back to the start of the turn holding that position, for a jump.
   */
  async page(
    sessionId: string,
    before: number,
    from?: number,
    images: ImageMode = 'refs',
  ): Promise<OlderPage> {
    const live = this.live.get(sessionId)
    if (live) {
      return this.withBytes(live, images, () => {
        // Patches go out before the page, so the renderer has every change to the entries it holds.
        this.flushPatches(live)
        const { order, byId } = live.thread
        const end = this.indexAt(live, before)
        let start = from === undefined ? pageStart(order, byId, end) : this.indexAt(live, from)
        if (from !== undefined) {
          start = Math.min(start, end)
          while (start > 0 && !opensTurn(byId[order[start]!]!, byId[order[start - 1]!]!)) start--
        }
        return {
          entries: order.slice(start, end).map((id) => stripLegacyBotContextFromEntry(byId[id]!)),
          older: start > 0 ? this.posAt(live, start) : null,
        }
      })
    }
    const record = this.recordOf(sessionId)
    const page = await this.readPage(record, (store) =>
      store.page(sessionId, before, from ?? null, images),
    )
    if (this.live.has(sessionId) || !this.has(sessionId)) {
      return this.page(sessionId, before, from, images)
    }
    const hydrated = await this.hydratePage(sessionId, page)
    return hydrated
      ? { entries: hydrated.entries.map(settled), older: hydrated.older }
      : { entries: [], older: null }
  }

  /** One entry of the thread whole, as a device opens a step its page held as a digest. */
  async entry(
    sessionId: string,
    entryId: string,
    images: ImageMode = 'refs',
  ): Promise<ThreadEntry> {
    const live = this.live.get(sessionId)
    if (live) {
      const { entries } = await this.withBytes(live, images, () => {
        // Patches go out first, so the patches after the entry are the ones it does not hold.
        this.flushPatches(live)
        const entry = live.thread.byId[entryId]
        return { entries: entry ? [stripLegacyBotContextFromEntry(entry)] : [] }
      })
      if (!entries[0]) throw notFound(t('session.noEntry'))
      return entries[0]
    }
    const record = this.recordOf(sessionId)
    const store = this.deps.threads
    let stored: StoredEntry | null = null
    if (store && record.acpSessionId) {
      try {
        stored = await store.entry(sessionId, entryId, images)
      } catch (error) {
        this.deps.diagnostics.log(
          'warn',
          `Could not read the thread of session ${record.id}: ${(error as Error).message}`,
        )
      }
    }
    if (this.live.has(sessionId) || !this.has(sessionId)) {
      return this.entry(sessionId, entryId, images)
    }
    // A tool entry stored with an artifact link comes as the page gives it, without the link.
    const entry =
      stored && this.isCurrent(record, stored.head)
        ? sanitizeEntries(splitLinks([stored.entry]) ?? [stored.entry]).find(
            ({ id }) => id === entryId,
          )
        : undefined
    if (!entry) throw notFound(t('session.noEntry'))
    return settled(entry)
  }

  /** What waits for the user's answer in a session, for a client that shows only that. */
  async requests(
    sessionId: string,
    images: ImageMode = 'refs',
  ): Promise<{ entries: ThreadEntry[] }> {
    this.recordOf(sessionId)
    const live = this.live.get(sessionId)
    if (!live) return { entries: [] }
    return this.withBytes(live, images, () => {
      // Patches go out first, so the patches after the entries are the ones they do not hold.
      this.flushPatches(live)
      const entries = waitingEntries(live)
      const askedAt: Record<string, number> = {}
      for (const entry of entries) {
        const key =
          entry.kind === 'tool' || entry.kind === 'bot_work_request'
            ? entry.permission?.requestId
            : entry.id
        const at = key === undefined ? undefined : live.waitingSince.get(key)
        if (at !== undefined) askedAt[entry.id] = at
      }
      return { entries, askedAt }
    })
  }

  // The requests to the model, read from the agent's own record when the Requests pane asks; none
  // of it is kept or logged.

  private requestsTarget(sessionId: string): RequestsTarget {
    const record = this.recordOf(sessionId)
    const parent =
      record.origin === 'subagent' && record.parentId ? this.recordOf(record.parentId) : null
    return {
      agentId: record.agentId,
      cwd: workDir(record),
      acpSessionId: record.acpSessionId,
      configDir: record.configDir ?? null,
      parentAcpSessionId: parent?.acpSessionId ?? null,
    }
  }

  async modelRequests(sessionId: string, before: string | null): Promise<ModelRequestsPage | null> {
    const target = this.requestsTarget(sessionId)
    return (await this.deps.modelRequests?.page(target, before)) ?? null
  }

  async modelRequestsOverview(sessionId: string): Promise<ModelRequestsOverview | null> {
    const target = this.requestsTarget(sessionId)
    return (await this.deps.modelRequests?.summary(target)) ?? null
  }

  async modelRequestRaw(sessionId: string, raw: string, full: boolean): Promise<ModelRequestRaw> {
    const reader = this.deps.modelRequests
    if (!reader) throw notFound(t('session.noRequestRecord'))
    return reader.raw(this.requestsTarget(sessionId), raw, full)
  }

  // The message outline.

  /** The session's user messages, oldest first: first line, the text a filter reads, time and title. */
  async outline(sessionId: string): Promise<{ entries: OutlineEntry[] }> {
    const { rows } = await this.outlineRows(sessionId)
    return { entries: rows.map((row) => ({ ...row, text: firstLine(row.text), body: row.text })) }
  }

  /**
   * The sessions whose messages hold every word of `query`, each with its latest such message, as
   * the index finds them. A session no session list shows is left out before the most recently
   * changed `SEARCH_SESSIONS` are kept.
   */
  async search(
    query: string,
  ): Promise<{ hits: ConversationHit[]; indexing: SearchIndexing | null }> {
    const words = queryWords(query)
    const threads = this.deps.threads
    if (!longEnough(words) || !threads) return { hits: [], indexing: null }
    const { candidates, indexing } = await threads.search(words)
    const picks = candidates.filter((c) => this.searchable(c.sessionId)).slice(0, SEARCH_SESSIONS)
    const found = new Map(
      (await threads.snippets(words, picks)).map((snippet) => [snippet.sessionId, snippet]),
    )
    const hits = picks.flatMap((candidate): ConversationHit[] => {
      const snippet = found.get(candidate.sessionId)
      if (!snippet) return []
      return [
        {
          sessionId: candidate.sessionId,
          pos: candidate.pos,
          entryId: snippet.entryId,
          role: snippet.role,
          snippet: snippet.snippet,
          matches: candidate.matches,
        },
      ]
    })
    return { hits, indexing }
  }

  /**
   * The messages of one session that hold every word of `query`, oldest first. A live session
   * writes its pending entries first, so a reply that has just ended is found.
   */
  async find(
    sessionId: string,
    query: string,
  ): Promise<{ matches: SessionFindMatch[]; capped: boolean; indexing: SearchIndexing | null }> {
    const words = queryWords(query)
    const threads = this.deps.threads
    if (!longEnough(words) || !threads) return { matches: [], capped: false, indexing: null }
    const live = this.live.get(sessionId)
    if (!live && !this.records.has(sessionId)) {
      return { matches: [], capped: false, indexing: null }
    }
    if (live) this.checkpoint(live)
    const { matches, capped, indexing } = await threads.find(sessionId, words, FIND_MESSAGES)
    return { matches, capped, indexing }
  }

  /** Whether a session list shows the session: not a sub-agent's, not archived with its tree. */
  private searchable(sessionId: string): boolean {
    const live = this.live.get(sessionId)
    const record = live?.record ?? this.records.get(sessionId)
    return (
      record !== undefined &&
      record.origin !== 'subagent' &&
      !live?.prepared &&
      !this.missing.has(sessionId) &&
      !this.isArchived(record)
    )
  }

  /**
   * The user messages with their text and titles, and the session's model: from memory while it
   * is live, with the titles stored, and from the thread store otherwise.
   */
  private async outlineRows(
    sessionId: string,
  ): Promise<{ rows: OutlineRow[]; model: string | null }> {
    const live = this.live.get(sessionId)
    const record = live?.record ?? this.recordOf(sessionId)
    // The store gets the pending entries first, so it holds the thread titles are kept with.
    if (live) this.checkpoint(live)
    const stored = await this.readOutline(record)
    const current = this.live.get(sessionId)
    if (!current) {
      return stored
        ? { rows: stored.entries, model: modelOf(stored.session.config) }
        : { rows: [], model: null }
    }
    const titles = new Map(stored?.entries.map((row) => [row.pos, row.title]))
    const rows: OutlineRow[] = []
    for (const id of current.thread.order) {
      const entry = current.thread.byId[id]
      const pos = current.positions.get(id)
      if (
        entry?.kind !== 'user' ||
        entry.from ||
        entry.approval ||
        entry.kettu ||
        pos === undefined
      ) {
        continue
      }
      rows.push({
        pos,
        entryId: id,
        text: outlineText(entry.content),
        title: titles.get(pos) ?? null,
        ...(entry.at !== undefined && { at: entry.at }),
      })
    }
    return { rows, model: modelOf(current.thread.session.config) }
  }

  /** What the session made, for its card in the sidebar, a live session's latest entries included. */
  async outputs(sessionId: string): Promise<SessionOutputs> {
    const live = this.live.get(sessionId)
    const record = live?.record ?? this.recordOf(sessionId)
    if (live) this.checkpoint(live)
    const store = this.deps.threads
    const none: SessionOutputs = {
      artifacts: [],
      references: [],
      reply: null,
      turnMs: null,
      turnStartedAt: live?.thread.session.turnStartedAt ?? null,
    }
    if (!store || !record.acpSessionId) return none
    try {
      const stored = await store.outputs(record.id, this.deps.artifactAccount?.() ?? null)
      if (!stored || !this.isCurrent(record, stored.head)) return none
      const dismissed = dismissedReferenceKeys(record)
      const references =
        dismissed.size === 0
          ? stored.outputs.references
          : stored.outputs.references.filter((url) => {
              const key = githubReferenceKey(url)
              return !key || !dismissed.has(key)
            })
      return { ...stored.outputs, references, turnStartedAt: none.turnStartedAt }
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not read what session ${record.id} made: ${(error as Error).message}`,
      )
      return none
    }
  }

  private async readOutline(record: SessionRecord): Promise<StoredOutline | null> {
    const store = this.deps.threads
    if (!store || !record.acpSessionId) return null
    try {
      const outline = await store.outline(record.id)
      if (!outline || !this.isCurrent(record, outline.head)) return null
      return {
        ...outline,
        entries: outline.entries.map((row) => ({
          ...row,
          text: stripLegacyBotContext(row.text).slice(0, OUTLINE_TEXT),
          title: sanitizedTitle(row.title),
        })),
      }
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not read the outline of session ${record.id}: ${(error as Error).message}`,
      )
      return null
    }
  }

  /**
   * Has the agent title the session's untitled messages and stores the titles. One runs at a time
   * for a session, and none for 5 minutes after one failed; either way the answer is empty.
   */
  async outlineTitles(sessionId: string): Promise<{ titles: OutlineTitle[] }> {
    const record = this.recordOf(sessionId)
    const failedAt = this.summaryFailedAt.get(sessionId)
    if (
      record.origin === 'subagent' ||
      this.titling.has(sessionId) ||
      (failedAt !== undefined && this.now() - failedAt < SUMMARY_RETRY_MS)
    ) {
      return { titles: [] }
    }
    this.titling.add(sessionId)
    let writer = record.agentId
    try {
      const { rows, model } = await this.outlineRows(sessionId)
      const untitled = rows.filter((row) => row.title === null && row.text.trim() !== '')
      if (untitled.length === 0) return { titles: [] }
      const target = lightTarget(this.deps.settings().lightModel, record.agentId, model)
      writer = target.agentId
      const runtime = await this.deps.agents.ensureReady(target.agentId)
      await mkdir(this.deps.reportsDir, { recursive: true })
      const titles = await writeTitles(runtime, {
        dir: this.deps.reportsDir,
        model: target.model,
        messages: untitled,
        log: (message) => this.deps.diagnostics.log('warn', message),
      })
      this.summaryFailedAt.delete(sessionId)
      await this.deps.threads?.setOutlineTitles(sessionId, titles).catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `Could not store the outline titles of session ${sessionId}: ${(error as Error).message}`,
        )
      })
      return { titles }
    } catch (error) {
      this.summaryFailedAt.set(sessionId, this.now())
      this.deps.diagnostics.log(
        'warn',
        `${this.deps.agents.name(writer)}: could not title the outline of session ${sessionId}: ${logText(error)}`,
      )
      return { titles: [] }
    } finally {
      this.titling.delete(sessionId)
    }
  }

  private closedView(record: SessionRecord): SessionView {
    return {
      id: record.id,
      agentId: record.agentId,
      projectPath: record.projectPath,
      acpSessionId: record.acpSessionId || null,
      status: 'closed',
      title: sanitizedTitle(record.title),
      config: [],
      commands: [],
      usage: null,
      error: null,
      turnStartedAt: null,
      turnStartUsed: null,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      parentId: record.parentId,
      origin: record.origin,
      routine: record.routine ?? null,
      bot: record.bot ?? null,
      subagent:
        record.origin === 'subagent'
          ? {
              description: record.description,
              canCancel: false,
              stateKnown: false,
              stopReason: null,
            }
          : null,
      queue: record.queue ?? [],
      // A queue from before a close or a restart waits until the user resumes it.
      queuePaused: (record.queue?.length ?? 0) > 0,
      ...(record.rewound ? { rewound: { turns: record.rewound.turns } } : {}),
      ...(record.noRewind ? { noRewind: true } : {}),
      ...(record.interrupted ? { interrupted: { ...record.interrupted } } : {}),
      ...(record.origin === 'subagent'
        ? {}
        : {
            sideChat: { route: this.sideRouteOf(record.agentId), answerAgent: null, entries: [] },
          }),
    }
  }

  private makeLive(record: SessionRecord, saved: boolean, status: SessionStatus): Live {
    const view: SessionView = { ...this.closedView(record), status }
    const seq = this.seqs.get(record.id) ?? 0
    const target: SessionTarget = {
      context: () => ({
        thread: live.thread,
        replaying: live.replaying,
        cancelling: live.turn ? live.turn.cancelRequested : live.unansweredCancel !== null,
        scope: live.scope,
        now: this.now(),
        nextId: () => this.nextId(live),
        sessionIdFor: (acpSessionId) => this.findByAcp(record.agentId, acpSessionId)?.id ?? null,
      }),
      apply: (output) => this.applyOutput(live, output),
      requestPermission: (request, signal) => this.requestPermission(live, request, signal),
      hasPermissionPlugins: () =>
        Boolean(
          this.deps.plugins?.wants('session.permissionRequested') && live.record.origin === 'user',
        ),
      checkPermissionPlugin: (request, signal) => this.checkPermissionPlugin(live, request, signal),
      send: (text, options) => this.sendForUser(live, text, options),
      requeue: (texts) => this.requeue(live, texts),
      startMode: () => startModeIn(this.deps.settings(), record.agentId) ?? null,
      readAgentFile: (file) => this.deps.agentFile?.(record.id, file) ?? Promise.resolve(null),
      readProjectFile: (file) => this.deps.projectFile?.(record.id, file) ?? Promise.resolve(null),
      hasSubagent: (acpSessionId) => this.hasStoredSubagent(record.agentId, acpSessionId),
      prepareSubagent: (acpSessionId) => this.prepareSubagentLive(live, acpSessionId),
    }
    const live: Live = {
      id: record.id,
      record,
      saved,
      thread: threadFromSnapshot({ session: view, entries: [], seq }),
      seq,
      queue: [],
      timer: null,
      lastFlushAt: 0,
      counter: 0,
      scope: newTurnScope(),
      replaying: false,
      turn: null,
      childRunning: false,
      childStartedAt: null,
      mentioned: false,
      permissions: new Map(),
      workRequests: new Map(),
      answered: new Map(),
      origins: new Map(),
      lateCards: new Set(),
      originsAnswered: new Map(),
      apps: new Map(),
      appsAnswered: new Map(),
      setups: new Map(),
      ask: null,
      waitingSince: new Map(),
      activity: new ToolActivity(),
      sender: null,
      failure: null,
      signInNotices: [],
      unread: this.persistedUnread(record),
      errorSeen: false,
      connection: null,
      target,
      opening: null,
      attaching: null,
      detaching: null,
      closing: false,
      removing: false,
      positions: new Map(),
      nextPos: 0,
      dirty: new Set(),
      sessionDirty: false,
      rewrite: false,
      writes: 0,
      lastWrite: Promise.resolve(true),
      writeFailures: 0,
      retryAt: 0,
      fullNoticed: false,
      cutNoticeId: null,
      partial: false,
      emptyReplay: false,
      blobs: new Map(),
      keeper: null,
      replayPlanItems: null,
      checkpointTimer: null,
      used: false,
      typed: false,
      first: null,
      heldFirst: null,
      queuedBy: new Map(),
      queuedLanguages: new Map(),
      kettuQueued: new Map(),
      interruptibleWaits: new Set(),
      wakingInterruptible: false,
      userTurn: false,
      titlePrompt: null,
      titleLanguage: null,
      titleWriting: false,
      titleFailedAt: null,
      titleLocalizationAttempted: false,
      listedTitleTimer: null,
      startValues: {},
      unansweredCancel: null,
      background: false,
      backgroundListed: false,
      stillShown: 'null',
      scheduled: 0,
      held: null,
      agentTurn: false,
      autoSteering: false,
      prepared: null,
      routineMode: null,
      routineScope:
        record.origin === 'bot_main' && record.bot?.botId
          ? (this.deps.botMainScope?.(record.bot.botId, record.agentId, record.id) ?? null)
          : null,
      routineTurnStarted: false,
      routineTurnEnded: false,
      botTurn: false,
      startedMode: null,
      taskPermission: null,
      stepStructuredReport: false,
      stepFallbackPrompt: null,
      sessionAlwaysAllow: record.sessionAlwaysAllow === true,
      idleSince: null,
      hiddenSince: this.inFront(record.id) ? null : this.now(),
      releaseTimer: null,
      unloadTimer: null,
      agyCompletedSubagentIds: new Set(),
      releaseAfterIdle: null,
      harnessVersion: null,
      resumeRead: null,
      lastCacheSample: null,
      compactedSinceBaseline: false,
      contextOverflowCompactTried: false,
      contextOverflowNoticeShown: false,
      modelsReadAt: null,
      modelsRead: null,
      refreshedModels: new Set(),
      contextTimer: null,
      contextDueAt: 0,
      contextDirty: false,
      contextOwed: false,
      contextRevision: 0,
      contextFailures: 0,
      contextReadAt: 0,
      usageVersion: 0,
      contextUsageVersion: 0,
      lastBreakdown: null,
      lastCompletedRequest: null,
      archiveAfterTurn: null,
      sendNext: false,
      sendNextInterSession: false,
      pendingInterSession: record.pendingInterSession ? [...record.pendingInterSession] : [],
      interSessionTimer: null,
      deliveringInterSession: false,
      setAside: null,
      setAsideDirty: false,
      cutAt: null,
      rewinding: null,
    }
    this.live.set(record.id, live)
    this.deps.agents.sessionsChanged(record.agentId)
    return live
  }

  private attach(live: Live, connection: AgentConnection): void {
    if (live.connection && live.connection !== connection) {
      live.connection.unregister(live.record.acpSessionId, live.target)
    }
    live.connection = connection
    this.syncIdleRelease()
    connection.register(live.record.acpSessionId, live.target)
    // An agent that reports background tasks says so with a list, empty until it has any.
    if (
      reportsTasks(connection) &&
      live.record.origin !== 'subagent' &&
      live.thread.session.background === undefined
    ) {
      this.update(live, { background: [] })
    }
  }

  /**
   * What an attach of the session hands its agent: the Marketplace's skills, Kettu's own with them
   * while the session reaches Kettu's server, the MCP servers, the artifacts service to an agent
   * that takes MCP over HTTP while Kettu's server is on for it, then the Marketplace's servers
   * meant for its agent, and Kettu's memory while it is on. An agent that adds to its system
   * prompt when a session starts gets the guide, memory and role as one text.
   */
  private async attachOptions(
    sessionId: string,
    record: SessionRecord,
    runtime: AgentRuntime | null | undefined,
  ): Promise<SessionOptions> {
    const project = await this.projectState(sessionId, record)
    const projectHooks = this.projectHooksGate(sessionId)
    const own = this.kettuServers(sessionId, record, runtime)
    const reached = own.length > 0
    if (record.origin === 'task') {
      const live = this.live.get(sessionId)
      const structured = Boolean(
        this.deps.mcp && runtime && (!runtime.init.capabilities.mcpHttp || !runtime.kettu),
      )
      if (live) {
        live.stepStructuredReport = structured
        if (structured && live.stepFallbackPrompt !== null && live.first) {
          const fallbackContent: UserContent[] = [{ type: 'text', text: live.stepFallbackPrompt }]
          live.first = { ...live.first, content: fallbackContent }
          const existing = live.thread.byId[live.first.entryId]
          if (existing?.kind === 'user') {
            this.emit(live, [
              { op: 'entry.update', id: live.first.entryId, changes: { content: fallbackContent } },
            ])
          }
        }
        live.stepFallbackPrompt = null
      }
    }
    const skills = (await this.deps.skills?.(record, reached)) ?? {}
    const memory = await this.memoryFor(sessionId, record, reached)
    const role = record.role ? roleBlock(record.role.title, record.role.instructions) : null
    const workspace = sessionWorkspace(record, this.deps.platform)
    const workspacePrompt = this.workspacePromptFor(record, runtime, workspace)
    const botContext = await this.botMainContextFor(sessionId, record)
    const suggestMode = this.suggestModeFor(record, runtime)
    const planTool = this.usesPlanTool(record, runtime)
    const agySuggestRoute = this.pinnedAgySuggestRoute(record, runtime)
    const append = runtime?.connection.systemPromptAppend
      ? kettuAhead(
          reached ? (this.deps.mcp?.guide(record.agentId, suggestMode, planTool) ?? null) : null,
          memory?.text ?? null,
          role,
          workspacePrompt,
          botContext,
        )
      : null
    return {
      mcpServers: [
        ...own,
        ...(await this.libraryServers(sessionId, record, runtime, own, project.servers)),
      ],
      ...skills,
      ...(project.trusted ? { projectTrusted: true } : {}),
      ...(project.declared.length > 0 ? { projectServers: project.declared } : {}),
      ...(projectHooks ? { projectHooks } : {}),
      ...(memory ? { memory } : {}),
      ...(record.instructionsAhead ? { promptAhead: true } : {}),
      ...(role ? { role } : {}),
      ...(workspacePrompt ? { workspace: workspacePrompt } : {}),
      ...(botContext ? { botContext } : {}),
      ...(workspace.extraRoots.length > 0 ? { additionalDirectories: workspace.extraRoots } : {}),
      ...(append ? { systemPromptAppend: append } : {}),
      ...(this.deps.settings().promptSuggestions ? { suggestions: true } : {}),
      ...(agySuggestRoute !== undefined ? { agySuggestRoute } : {}),
      ...(record.customTitle !== undefined ||
      record.titleSource === 'given' ||
      record.titleSource === 'written'
        ? { titled: true }
        : {}),
      ...(record.branchLeafId !== undefined ? { branchLeafId: record.branchLeafId } : {}),
      ...(record.origin === 'routine' ||
      record.origin === 'task' ||
      record.origin === 'bot_work' ||
      (this.live.get(sessionId)?.routineScope ?? null) !== null
        ? { enforcePermissions: true }
        : {}),
    }
  }

  /**
   * Kettu's memory as the session starts with it, while memory is on: the index of its project's
   * memory and global memory, or global memory alone for a session outside Kettu's projects.
   * `tools`: the agent reaches Kettu's server, and with it the memory tools.
   */
  private async memoryFor(
    sessionId: string,
    record: SessionRecord,
    tools: boolean,
  ): Promise<SessionMemory | null> {
    const memory = this.deps.memory
    if (!memory?.enabled) return null
    const project = this.deps.projects.find(record.projectPath)?.path ?? null
    try {
      const text = await memory.index(project, tools)
      // The main chat gets its Bot's memory in its own context block.
      const bot = record.origin === 'bot_main' ? null : record.bot
      if (!bot || !memory.botIndex) return { text }
      const own = await memory.botIndex(bot.botId)
      const name = bot.botName ?? bot.botId
      const block = [
        `<kettu-bot-memory bot="${name}">`,
        `Bot memory (layer: bot, this Bot's own; on conflict the project's memory wins, then this, then global):`,
        own,
        ...(bot.role === 'work' ? [botMemoryOnFinish(this.isExternalBotSession(sessionId))] : []),
        '</kettu-bot-memory>',
      ].join('\n')
      return { text: `${block}\n${text}` }
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not read Kettu's memory for ${sessionId}: ${(error as Error).message}`,
      )
      return null
    }
  }

  /**
   * What the session's folder declares for itself as this attach hands it on: the servers of its
   * files the user let start, which Kettu runs; whether the harness may load the folder's own
   * settings; and the names its files declare that the harness must not start itself. Whatever
   * nobody answered for waits for the user in the session's thread and stays held meanwhile.
   */
  private async projectState(sessionId: string, record: SessionRecord): Promise<ProjectState> {
    const none: ProjectState = { servers: [], trusted: false, declared: [] }
    const read = this.deps.folderDeclared
    const answers = this.deps.projectMcp
    if (!read || !answers) return none
    const cwd = workDir(record)
    let declared: FolderDeclared
    try {
      declared = await read(cwd, record.agentId)
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not read what ${cwd} declares: ${(error as Error).message}`,
      )
      return none
    }
    const folder = await this.folderKey(cwd)
    const { settings } = declared
    const hooks = this.deps.projectHooks
    const settingsAllowed =
      settings && hooks ? hooks.allowed(folder, settings.digest, settings.harness) : null
    const plan = folderHandOff(
      declared,
      (server) => answers.allowed(folder, server),
      settingsAllowed,
    )
    if (plan.unanswered.length > 0 || plan.askSettings) {
      this.askProject(sessionId, folder, {
        servers: plan.unanswered,
        settings: plan.askSettings,
        files: [
          ...plan.unanswered.flatMap((server) => server.files),
          ...(plan.askSettings?.files ?? []),
        ],
        selfRun: plan.selfRun,
      })
    }
    if (declared.notice) this.noticeProject(sessionId, declared.notice)
    return { servers: plan.servers, trusted: plan.trusted, declared: declared.harnessServers }
  }

  /**
   * Names, once in the session, what its folder makes a harness with no switch for it run on the
   * first message, which goes out as usual; again only once that changes.
   */
  private noticeProject(sessionId: string, notice: FolderNotice): void {
    const live = this.live.get(sessionId)
    if (!live) return
    const shown = this.projectNotices.get(sessionId)
    if (shown === notice.digest) return
    const earlier = live.thread.order.some((id) => {
      const entry = live.thread.byId[id]
      return entry?.kind === 'project_mcp' && entry.notice === true
    })
    this.projectNotices.set(sessionId, notice.digest)
    // After a restart only a change shows it again.
    if (shown === undefined && earlier) return
    const entry: ProjectMcpEntry = {
      kind: 'project_mcp',
      id: this.nextId(live),
      servers: notice.servers,
      items: notice.items,
      files: notice.files,
      notice: true,
      decision: null,
      after: agentEntryBefore(live.thread),
    }
    this.emit(live, [{ op: 'entry.add', entry }])
  }

  /** Lets the user answer, in the session's thread, for the hooks its folder's settings declare. */
  private projectHooksGate(sessionId: string): ProjectHooksGate | undefined {
    const answers = this.deps.projectHooks
    if (!answers) return undefined
    return {
      hold: async (cwd, hooks) => {
        const folder = await this.folderKey(cwd)
        const allowed = answers.allowed(folder, hooks.digest)
        if (allowed === null) {
          this.askProject(sessionId, folder, {
            servers: [],
            settings: {
              harness: 'claude-code',
              digest: hooks.digest,
              items: hooks.hooks.map(hookItem),
              files: [],
            },
            files: ['.claude/settings.json'],
          })
        }
        return allowed !== true
      },
      held: async (cwd, hooks) => answers.allowed(await this.folderKey(cwd), hooks.digest) !== true,
    }
  }

  /**
   * The key the user's answers about a folder's MCP servers and hooks are kept by: a session's
   * worktree shares its project's, as switching branches in the project's folder would.
   */
  private async folderKey(folder: string): Promise<string> {
    const platform = this.deps.platform
    let canonical: string
    try {
      canonical = await canonicalizePath(folder, platform, realpath)
    } catch {
      canonical = folder
    }
    return pathKey(this.worktreeProject(canonical) ?? canonical, platform)
  }

  /**
   * The session's folder declares servers or settings nobody answered for: one card asks the user
   * for the folder, taking up what a later start of the session finds too.
   */
  private askProject(sessionId: string, folder: string, ask: ProjectAsk): void {
    const live = this.live.get(sessionId)
    if (!live) return
    const card = this.projectCards.get(sessionId)
    const open = card ? live.thread.byId[card.entryId] : undefined
    if (card?.folder === folder && open?.kind === 'project_mcp' && open.decision === null) {
      const known = new Set(card.servers.map((server) => server.digest))
      const added = ask.servers.filter((server) => !known.has(server.digest))
      const settings =
        ask.settings && ask.settings.digest !== card.settings?.digest ? ask.settings : null
      if (added.length === 0 && !settings) return
      card.servers.push(...added.map(({ name, digest }) => ({ name, digest })))
      if (settings) card.settings = { harness: settings.harness, digest: settings.digest }
      const selfRun = [...new Set([...(open.selfRun ?? []), ...(ask.selfRun ?? [])])]
      const changes = {
        servers: [...open.servers, ...added.map(({ name, target }) => ({ name, target }))],
        items: settings ? settings.items : (open.items ?? []),
        files: [...new Set([...(open.files ?? []), ...ask.files])],
        ...(selfRun.length > 0 ? { selfRun } : {}),
      }
      this.emit(live, [{ op: 'entry.update', id: card.entryId, changes }])
      return
    }
    const entry: ProjectMcpEntry = {
      kind: 'project_mcp',
      id: this.nextId(live),
      servers: ask.servers.map(({ name, target }) => ({ name, target })),
      items: ask.settings?.items ?? [],
      files: [...new Set(ask.files)],
      ...(ask.selfRun && ask.selfRun.length > 0 ? { selfRun: ask.selfRun } : {}),
      decision: null,
      after: agentEntryBefore(live.thread),
    }
    this.projectCards.set(sessionId, {
      entryId: entry.id,
      folder,
      servers: ask.servers.map(({ name, digest }) => ({ name, digest })),
      settings: ask.settings
        ? { harness: ask.settings.harness, digest: ask.settings.digest }
        : null,
    })
    this.emit(live, [{ op: 'entry.add', entry }])
  }

  /**
   * A window's or a device's answer to a card holding its folder's own servers and settings. The
   * first one counts: it is kept for the folder, settles every card of the folder it answers in
   * full, and every session of the folder lets go of its agent once idle, so its next attach
   * takes up what the user allowed.
   */
  answerProjectMcp(
    sessionId: string,
    entryId: string,
    decision: ProjectMcpDecision,
    device?: FromDevice,
  ): void {
    this.recordOf(sessionId)
    const live = this.live.get(sessionId)
    const entry = live?.thread.byId[entryId]
    if (!live || entry?.kind !== 'project_mcp') throw notFound(t('session.waiting.mcp.gone'))
    if (entry.decision !== null) {
      throw new HostError('not_found', t('session.waiting.mcp.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    const card = this.projectCards.get(sessionId)
    const answers = this.deps.projectMcp
    if (card?.entryId !== entryId || !answers) throw notFound(t('session.waiting.mcp.gone'))
    answers.answer(card.folder, card.servers, decision)
    if (card.settings) {
      this.deps.projectHooks?.answer(
        card.folder,
        card.settings.digest,
        decision,
        card.settings.harness,
      )
    }
    const settled = (other: ProjectCard): boolean =>
      other.servers.every((server) => answers.allowed(other.folder, server) !== null) &&
      (!other.settings ||
        this.deps.projectHooks?.allowed(
          other.folder,
          other.settings.digest,
          other.settings.harness,
        ) !== null)
    for (const [id, other] of [...this.projectCards]) {
      if (other.folder !== card.folder) continue
      const otherLive = this.live.get(id)
      const waiting = otherLive?.thread.byId[other.entryId]
      if (!otherLive || waiting?.kind !== 'project_mcp' || waiting.decision !== null) {
        this.projectCards.delete(id)
        continue
      }
      if (!settled(other)) continue
      this.projectCards.delete(id)
      const changes = { decision, ...(device ? { device } : {}) }
      this.emit(otherLive, [{ op: 'entry.update', id: other.entryId, changes }])
    }
    if (decision !== 'skip') void this.reattachFolder(card.folder)
  }

  /** Every attached session of the folder lets go of its agent once idle, to attach again. */
  private async reattachFolder(folder: string): Promise<void> {
    for (const live of [...this.live.values()]) {
      if (live.prepared || !live.connection || !this.canReopen(live)) continue
      let key: string
      try {
        key = await this.folderKey(workDir(live.record))
      } catch {
        continue
      }
      if (key !== folder || !this.live.has(live.id)) continue
      live.releaseAfterIdle = PROJECT_ALLOWED_REASON
      this.refreshRelease(live)
    }
  }

  /**
   * An answer to a card of an older version that held a folder's hooks alone; none is open any
   * more, since such a card is no longer made and an open one ended with its session.
   */
  answerProjectHooks(sessionId: string, entryId: string): void {
    this.recordOf(sessionId)
    const entry = this.live.get(sessionId)?.thread.byId[entryId]
    if (entry?.kind === 'project_hooks' && entry.decision !== null) {
      throw new HostError('not_found', t('session.waiting.hooks.answered'), {
        reason: ALREADY_ANSWERED,
        device: entry.device ?? null,
      })
    }
    throw notFound(t('session.waiting.hooks.gone'))
  }

  /** The artifacts service, for an agent that takes MCP over HTTP while Kettu's server is on for it. */
  private kettuServers(
    sessionId: string,
    record: SessionRecord,
    runtime: AgentRuntime | null | undefined,
  ): McpServer[] {
    if (!this.deps.mcp || !runtime) return []
    return runtime.init.capabilities.mcpHttp && runtime.kettu
      ? this.deps.mcp.servers(
          sessionId,
          record,
          runtime.connection,
          this.suggestModeFor(record, runtime),
          this.usesPlanTool(record, runtime),
        )
      : []
  }

  /** Whether Kettu's `set_plan` MCP tool and prompt are exposed for this session. */
  private usesPlanTool(record: SessionRecord, runtime: AgentRuntime | null | undefined): boolean {
    return !usesBuiltInPlan(record.agentId, runtime?.init.version)
  }

  /**
   * The Antigravity suggestion mode for `record`: uses the route pinned at creation, falls back to
   * `'tool'` for legacy sessions that already received instructions before route persistence, and
   * reads `KETTU_AGY_SUGGEST` for fresh sessions.
   */
  private resolvedAgySuggestMode(record: SessionRecord): AgySuggestMode {
    if (record.suggestRoute !== undefined) return record.suggestRoute
    if (
      record.acpSessionId !== '' &&
      (record.systemPromptSentTo === record.acpSessionId ||
        record.memorySentTo === record.acpSessionId)
    ) {
      return 'tool'
    }
    return agySuggestMode()
  }

  /** The Antigravity suggestion route to persist when `session/new` creates this session. */
  private pinnedAgySuggestRoute(
    record: SessionRecord,
    runtime: AgentRuntime | null | undefined,
  ): AgySuggestMode | undefined {
    if (harnessOf(record.agentId) !== 'antigravity' || record.origin === 'subagent') {
      return undefined
    }
    if (record.suggestRoute !== undefined) return record.suggestRoute
    if (this.deps.settings().promptSuggestions) return this.resolvedAgySuggestMode(record)
    return runtime?.connection.systemPromptAppend ? 'off' : undefined
  }

  /** How the session's agent suggests the next message; null when it gives none. */
  private suggestionRouteOf(
    record: SessionRecord,
    runtime: AgentRuntime | null | undefined,
  ): SuggestionRoute | null {
    if (!runtime || record.origin === 'subagent') return null
    if (harnessOf(record.agentId) === 'antigravity') {
      return suggestionRoute(
        record.agentId,
        runtime.init.capabilities,
        runtime.connection.allowsKettuTools === true,
        this.resolvedAgySuggestMode(record),
      )
    }
    return suggestionRoute(
      record.agentId,
      runtime.init.capabilities,
      runtime.connection.allowsKettuTools === true,
    )
  }

  /** How the session's MCP server and guide should ask for next-message suggestions. */
  private suggestModeFor(
    record: SessionRecord,
    runtime: AgentRuntime | null | undefined,
  ): 'none' | 'tool' | 'marker' {
    if (!this.deps.settings().promptSuggestions) return 'none'
    const route = this.suggestionRouteOf(record, runtime)
    return route === 'tool' || route === 'marker' ? route : 'none'
  }

  private async libraryServers(
    sessionId: string,
    record: SessionRecord,
    runtime: AgentRuntime | null | undefined,
    own: McpServer[],
    project: readonly FolderServer[],
  ): Promise<McpServer[]> {
    if (!this.deps.mcp || !runtime) return []
    const live = this.live.get(sessionId)
    if (live) {
      live.libraryPrint = this.deps.mcp.libraryPrint?.(record)
      if (live.thread.session.mcpChanged?.length) this.update(live, { mcpChanged: [] })
    }
    return this.deps.mcp.library(
      sessionId,
      record,
      runtime.connection,
      runtime.init.capabilities,
      own.map((server) => server.name),
      project,
    )
  }

  /** Marks a Bot main session so its next turn injects refreshed hidden Bot context on the wire. */
  markBotContextDirty(sessionId: string): void {
    this.dirtyBotContextSessions.add(sessionId)
  }

  /** Reads the hidden `<kettu-bot-context>` block for a Bot main session, if any. */
  private async botMainContextFor(
    sessionId: string,
    record: SessionRecord,
  ): Promise<string | null> {
    if (record.origin !== 'bot_main' || !record.bot?.botId || !this.deps.botMainContext) {
      return null
    }
    try {
      const text = await this.deps.botMainContext(record.bot.botId, sessionId)
      return text && text.trim() ? text : null
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not read Bot context for ${sessionId}: ${(error as Error).message}`,
      )
      return null
    }
  }

  private dropLive(live: Live): void {
    this.dirtyBotContextSessions.delete(live.id)
    this.stopSuggesting(live.id)
    // A card still waiting goes unanswered; the session's next start asks again.
    const card = this.projectCards.get(live.id)
    const waiting = card ? live.thread.byId[card.entryId] : undefined
    if (card && waiting?.kind === 'project_mcp' && waiting.decision === null) {
      this.emit(live, [{ op: 'entry.update', id: card.entryId, changes: { decision: 'timeout' } }])
    }
    this.projectCards.delete(live.id)
    this.flushPatches(live)
    if (live.checkpointTimer) clearTimeout(live.checkpointTimer)
    if (live.releaseTimer) clearTimeout(live.releaseTimer)
    if (live.unloadTimer) clearTimeout(live.unloadTimer)
    if (live.contextTimer) clearTimeout(live.contextTimer)
    this.contextRuns.delete(live.id)
    if (live.listedTitleTimer) clearTimeout(live.listedTitleTimer)
    if (live.interSessionTimer) clearTimeout(live.interSessionTimer)
    live.interSessionTimer = null
    if (live.turn?.fallback) clearTimeout(live.turn.fallback)
    live.connection?.unregister(live.record.acpSessionId, live.target)
    this.deps.mcp?.detached(live.id)
    this.seqs.set(live.id, live.seq)
    this.live.delete(live.id)
    this.syncIdleRelease()
    this.updateBusy()
    this.deps.agents.sessionsChanged(live.record.agentId)
  }

  private saveIndex(): void {
    // JsonFile serializes when it writes, so the latest records go out without copies here.
    this.deps.file.save({
      version: 1,
      sessions: [...this.records.values()],
      ...(this.emptySessionsRemovedAt === null
        ? {}
        : { emptySessionsRemovedAt: this.emptySessionsRemovedAt }),
    })
  }

  private persist(live: Live): void {
    if (!live.saved) return
    const session = live.thread.session
    live.record.title = session.title
    live.record.updatedAt = session.updatedAt
    if (session.queue.length > 0) live.record.queue = session.queue
    else delete live.record.queue
    if (live.pendingInterSession.length > 0) {
      live.record.pendingInterSession = live.pendingInterSession
    } else {
      delete live.record.pendingInterSession
    }
    // Until the stored thread is read, the view has neither, and the record keeps what it had.
    if (session.usage?.cache) live.record.cache = session.usage.cache
    else if (session.usage?.pending) delete live.record.cache
    const model = modelOf(session.config)
    if (model !== null) live.record.model = model
    if (
      !isTakeoverCarry(live.record.carry) &&
      session.config.length > 0 &&
      !isSyntheticOnlyConfig(session.config)
    ) {
      live.record.config = agentValues(session.config)
    }
    this.records.set(live.id, live.record)
    this.saveIndex()
  }

  private save(live: Live): void {
    const added = !this.records.has(live.id)
    live.saved = true
    this.records.set(live.id, live.record)
    this.persist(live)
    if (added) {
      this.writeIndexNow()
      this.tellPlugins(live, 'session.started')
    }
    this.syncRunningSnapshot()
    this.scheduleCheckpoint(live)
  }

  /**
   * Tells the plugins of an event in a session the user works in, which no routine, workflow step
   * or subagent is. `content` reaches only a plugin that may read the conversation.
   */
  private tellPlugins(
    live: Live,
    event: PluginHookEvent,
    payload?: Record<string, unknown>,
    content?: Record<string, unknown>,
  ): void {
    const plugins = this.deps.plugins
    if (!plugins?.wants(event) || live.replaying || live.record.origin !== 'user') return
    plugins.emit(event, this.summary(live.id), payload, content)
  }

  /** For a session new to the index, which a host that dies within the debounce would lose. */
  private writeIndexNow(): void {
    void this.deps.file.flushWritten()
  }

  // Mapper output.

  /** Appends Kettu's `read_skill` skills for sessions whose agent does not load skill folders. */
  private withToolSkills(live: Live, commands: readonly SlashCommand[]): SlashCommand[] {
    const skills = this.deps.toolSkills?.(live.record)
    if (!skills || skills.length === 0) return [...commands]
    const seen = new Set(commands.map((command) => command.name))
    const extra: SlashCommand[] = []
    for (const skill of skills) {
      if (seen.has(skill.name)) continue
      seen.add(skill.name)
      extra.push({
        name: skill.name,
        description: skill.description,
        kind: 'skill',
        source: { kind: 'kettu' },
      })
    }
    return extra.length > 0 ? [...commands, ...extra] : [...commands]
  }

  private applyOutput(live: Live, output: MapperOutput): void {
    if (live.closing) return
    const modelBefore =
      live.thread.session.config.find((option) => option.category === 'model')?.value ?? null
    const keepTitle = live.record.titleSource === 'given' || live.record.titleSource === 'written'
    const patches =
      this.deps.toolSkills || keepTitle
        ? output.patches.flatMap((patch): Patch[] => {
            if (patch.op !== 'session.update') return [patch]
            let changes = patch.changes
            if (keepTitle && 'title' in changes) {
              const rest = { ...changes }
              delete rest.title
              if (Object.keys(rest).length === 0) return []
              changes = rest
            }
            if (this.deps.toolSkills && changes.commands) {
              changes = {
                ...changes,
                commands: this.withToolSkills(live, changes.commands),
              }
            }
            return changes === patch.changes ? [patch] : [{ ...patch, changes }]
          })
        : output.patches
    const finished = this.deps.plugins ? this.finishedTools(live, patches) : []
    const hadUsagePatch =
      !live.replaying &&
      patches.some((patch) => patch.op === 'session.update' && 'usage' in patch.changes)
    const hadConfigPatch =
      !live.replaying &&
      patches.some((patch) => patch.op === 'session.update' && 'config' in patch.changes)
    if (patches.length > 0) this.emit(live, patches)
    if (hadUsagePatch) live.usageVersion++
    if (hadConfigPatch && live.saved) this.persist(live)
    if (hadConfigPatch && live.record.origin !== 'subagent') {
      const model = live.thread.session.config.find((option) => option.category === 'model')
      if (model?.type === 'select' && model.choices && model.choices.length > 0) {
        this.deps.options?.opened(live.record.agentId, live.thread.session.config)
      }
    }
    for (const tool of finished) {
      this.tellPlugins(
        live,
        'session.toolFinished',
        { kind: tool.toolKind, status: tool.status },
        { title: tool.title },
      )
    }
    if (!live.replaying) {
      const modelAfter =
        live.thread.session.config.find((option) => option.category === 'model')?.value ?? null
      if (modelBefore !== null && modelAfter !== null && modelAfter !== modelBefore) {
        live.contextOverflowCompactTried = false
        live.contextOverflowNoticeShown = false
        this.update(live, { context: { key: '', breakdown: null, loading: false, error: null } })
      }
    }
    // A compacted context lost what went ahead of a prompt, so the next prompt sends it again.
    if (!live.replaying && output.patches.some((patch) => compacted(live.thread, patch))) {
      live.compactedSinceBaseline = true
      if (live.turn) live.turn.cacheCheck.compacted = true
      const compactedAt = output.patches.findLastIndex((patch) => compacted(live.thread, patch))
      const hasPostCompactionUsage = output.patches
        .slice(compactedAt + 1)
        .some(
          (patch) =>
            patch.op === 'session.update' &&
            Boolean(patch.changes.usage && !patch.changes.usage.pending),
        )
      if (!hasPostCompactionUsage) {
        const previous = live.thread.session.usage
        this.update(live, {
          context: { key: '', breakdown: null, loading: false, error: null },
          lastRequest: null,
          ...(previous
            ? {
                usage: {
                  used: 0,
                  size: previous.size,
                  cost: previous.cost,
                  tokens: previous.tokens,
                  pending: true,
                },
              }
            : {}),
        })
        live.usageVersion++
      }
      const clearedCache = live.record.cache !== undefined
      if (clearedCache) delete live.record.cache
      const clearedMemory = live.record.memorySentTo !== undefined
      if (clearedMemory) delete live.record.memorySentTo
      if (clearedCache || clearedMemory) this.persist(live)
      if (live.pendingInterSession.length > 0 && this.canSteerInterSession(live)) {
        this.scheduleInterSessionDelivery(live, true)
      }
    }
    for (const effect of output.effects) this.applyEffect(live, effect)
    if (!live.replaying && this.hasQueuedWake(live) && this.canWakeInterruptible(live)) {
      void this.drainInterruptibleWait(live)
    }
    if (
      !live.replaying &&
      output.patches.some(
        (patch) =>
          (patch.op === 'session.update' &&
            ('usage' in patch.changes || 'config' in patch.changes)) ||
          (patch.op === 'entry.add' &&
            ['agent', 'tool', 'compaction'].includes(patch.entry.kind)) ||
          (patch.op === 'entry.update' &&
            ['tool', 'compaction'].includes(live.thread.byId[patch.id]?.kind ?? '')),
      )
    ) {
      live.contextRevision++
      this.refreshContext(live, this.timings.contextDebounceMs)
    }
    this.touch(live.id)
  }

  /** The tool calls these patches finish, as the thread stands before they are applied. */
  private finishedTools(live: Live, patches: readonly Patch[]): FinishedTool[] {
    const done = (tool: ToolEntry): boolean =>
      tool.status === 'completed' || tool.status === 'failed'
    // The entries these patches add or change, as the later ones in the batch find them.
    const current = new Map<string, ToolEntry>()
    const find = (id: string): ToolEntry | undefined => {
      const known = live.thread.byId[id]
      return current.get(id) ?? (known?.kind === 'tool' ? known : undefined)
    }
    const out: FinishedTool[] = []
    for (const patch of patches) {
      if (patch.op === 'entry.add' && patch.entry.kind === 'tool') {
        const before = find(patch.entry.id)
        current.set(patch.entry.id, patch.entry)
        if (done(patch.entry) && !(before && done(before))) out.push(patch.entry as FinishedTool)
      } else if (patch.op === 'entry.update') {
        const before = find(patch.id)
        if (!before) continue
        const next = { ...before, ...patch.changes } as ToolEntry
        current.set(patch.id, next)
        if (done(next) && !done(before)) out.push(next as FinishedTool)
      }
    }
    return out
  }

  private applyEffect(live: Live, effect: MapperEffect): void {
    const { agentId } = live.record
    const folder = workDir(live.record)
    switch (effect.kind) {
      case 'artifactWrite':
        this.deps.artifactWrite?.(live.record.id, effect)
        break
      case 'limit':
        this.deps.agents.setLimit(agentId, effect.limit)
        break
      case 'limits-allowed':
        this.deps.agents.allowLimits(agentId)
        break
      case 'extra-usage':
        this.deps.agents.setExtraUsage(agentId, effect.inUse)
        break
      case 'title': {
        if (live.record.titleSource === 'given' || live.record.titleSource === 'written') break
        if (effect.title === null) {
          delete live.record.titleSource
          const fallback = this.firstUserText(live)
          if (fallback) this.update(live, { title: fallback })
          live.titlePrompt = null
          live.titleLanguage = null
        } else {
          live.record.titleSource = 'agent'
          live.titlePrompt = null
          if (!live.replaying) {
            this.maybeLocalizeUpstreamTitle(live, effect.title, live.titleLanguage)
          }
        }
        this.persist(live)
        break
      }
      case 'ignored':
        this.deps.diagnostics.ignored(agentId, live.id, `${effect.variant}: ${effect.detail}`)
        break
      case 'tool': {
        const git = this.deps.git()
        if (!git) break
        if (effect.phase === 'started') git.toolCallStarted(folder, live.id, effect.toolCallId)
        else {
          const entry = live.thread.byId[effect.entryId]
          const tool = entry?.kind === 'tool' ? entry : undefined
          git.toolCallEnded(folder, live.id, effect.toolCallId, {
            toolKind: effect.toolKind,
            status: tool?.status ?? 'failed',
            title: tool?.title,
            rawInput: tool?.rawInput,
            output: effect.output,
          })
        }
        break
      }
      case 'subagent':
        this.applySubagent(live, effect)
        break
      case 'background':
        live.background = true
        this.refreshRelease(live)
        break
      case 'backgroundRunning':
        live.background = effect.running
        live.backgroundListed = effect.listed
        this.refreshRelease(live)
        this.syncRunningSnapshot()
        break
      case 'scheduled':
        live.scheduled = effect.jobs
        this.refreshRelease(live)
        break
      case 'waitingBackground':
        this.setWaitingBackground(live, effect.waiting)
        break
      case 'interruptibleWait':
        if (effect.active) live.interruptibleWaits.add(effect.id)
        else live.interruptibleWaits.delete(effect.id)
        break
      case 'tasks':
        this.update(live, { background: effect.tasks })
        this.showStillRunning(live)
        break
      case 'suggestion': {
        // One that comes once the next turn started, as a queued message, is about the last one.
        const text = effect.text.trim()
        if (
          live.turn ||
          !text ||
          echoesInternalPrompt(text) ||
          !this.deps.settings().promptSuggestions
        ) {
          break
        }
        this.update(live, { suggestion: text })
        break
      }
      case 'agentTurn':
        this.agentTurn(live, effect)
        break
      case 'request':
        if (live.resumeRead) this.checkResumeRead(live, effect.cache)
        this.refreshContext(live, this.timings.contextDebounceMs)
        // A turn's transcript is read as it ends; a request between turns has a read of its own.
        if (live.turn) {
          live.turn.requested = true
          const check = live.turn.cacheCheck
          check.requestCount++
          const reqNow = this.now()
          if (!check.knownExpiredBeforeSend && check.knownTtlBeforeSend !== null) {
            const prevAt = check.lastObservedRequestAt ?? check.lastRequestAtBeforeSend
            if (prevAt !== null && reqNow - prevAt >= check.knownTtlBeforeSend) {
              check.expiredMidTurn = true
            }
          }
          check.lastObservedRequestAt = reqNow
        } else {
          this.persist(live)
          this.scheduleCacheRead(live)
        }
        break
      case 'contextRefresh':
        if (this.contextCurrent(live)) this.refreshContext(live, 0, true)
        break
      case 'replayImage': {
        // A replayed image has no file the host may read, so its bytes come with the replay and
        // stay in the thread store, where a later open finds them.
        const data = Buffer.from(effect.data, 'base64')
        const hash = createHash('sha256').update(data).digest('hex')
        live.blobs.set(hash, { hash, mime: effect.mimeType, data: new Uint8Array(data) })
        const entry = live.thread.byId[effect.entryId]
        if (entry?.kind !== 'user') break
        let changed = false
        const content = entry.content.map((item): UserContent => {
          if (
            item.type !== 'ref' ||
            item.ref.kind !== 'attachment' ||
            item.ref.attachment.id !== effect.attachmentId
          ) {
            return item
          }
          changed = true
          return {
            type: 'ref',
            ref: { kind: 'attachment', attachment: { ...item.ref.attachment, blob: hash } },
          }
        })
        if (changed) this.emit(live, [{ op: 'entry.update', id: entry.id, changes: { content } }])
        break
      }
    }
  }

  private scheduleCacheRead(live: Live): void {
    if (this.stopped || !this.deps.cacheTtl || this.cacheReads.has(live.id)) return
    const timer = setTimeout(() => {
      this.cacheReads.delete(live.id)
      void this.readCacheTtl(live)
    }, this.timings.cacheReadMs)
    timer.unref?.()
    this.cacheReads.set(live.id, timer)
  }

  /** Keeps the lifetime already known when the transcript names none. */
  private async readCacheTtl(live: Live): Promise<void> {
    const { agentId, acpSessionId, configDir } = live.record
    let ttl: number | null
    try {
      ttl =
        (await this.deps.cacheTtl?.(
          agentId,
          workDir(live.record),
          acpSessionId,
          configDir ?? null,
        )) ?? null
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Session ${live.id}: could not read the prompt cache: ${(error as Error).message}`,
      )
      return
    }
    if (this.stopped || ttl === null || live.closing || this.live.get(live.id) !== live) return
    const usage = live.thread.session.usage
    if (!usage?.cache || usage.cache.ttl === ttl) return
    this.update(live, { usage: { ...usage, cache: { ...usage.cache, ttl } } })
    this.persist(live)
    this.touch(live.id)
  }

  private firstUserText(live: Live): string | null {
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (entry?.kind === 'user') return fallbackTitle(entry.content)
    }
    return null
  }

  // Sub-sessions from the subagents RFD.

  private applySubagent(parent: Live, effect: Extract<MapperEffect, { kind: 'subagent' }>): void {
    const { agentId } = parent.record
    const now = this.now()
    let record = this.findByAcp(agentId, effect.sessionId)
    if (!record) {
      record = {
        id: randomUUID(),
        agentId,
        acpSessionId: effect.sessionId,
        projectPath: parent.record.projectPath,
        ...(parent.record.worktree
          ? { worktree: cloneWorktreeRecord(parent.record.worktree) }
          : {}),
        title: effect.title ?? null,
        createdAt: now,
        updatedAt: now,
        lastViewedAt: null,
        parentId: parent.id,
        origin: 'subagent',
        description: effect.description ?? null,
        branch: null,
        ...(parent.record.configDir ? { configDir: parent.record.configDir } : {}),
      }
    }
    let child = this.live.get(record.id)
    if (!child) {
      child = this.makeLive(record, false, 'ready')
      child.replaying = parent.replaying
      child.unread = false
      this.update(child, {
        subagent: {
          description: record.description,
          canCancel: false,
          stateKnown: true,
          stopReason: null,
        },
      })
    }
    if (parent.saved && !child.saved) this.save(child)
    if (parent.connection) this.attach(child, parent.connection)
    child.mentioned = true
    this.missing.delete(child.id)

    const entryId = `s:${child.id}`
    if (!parent.thread.byId[entryId]) {
      this.emit(parent, [
        { op: 'entry.add', entry: { kind: 'subagent', id: entryId, sessionId: child.id } },
      ])
    }

    const info = child.thread.session.subagent ?? {
      description: null,
      canCancel: false,
      stateKnown: true,
      stopReason: null,
    }
    const changes: Partial<SessionView> = {}
    const nextInfo = { ...info }
    if (effect.title !== undefined) changes.title = effect.title
    if (effect.description !== undefined) {
      nextInfo.description = effect.description
      child.record.description = effect.description
    }
    if (effect.canCancel !== undefined) nextInfo.canCancel = effect.canCancel
    // The path is the agent's word: only one inside the folder it works in is kept.
    if (
      effect.worktree &&
      isInside(effect.worktree.path, workDir(parent.record), this.deps.platform)
    ) {
      child.record.agentWorktree = { ...effect.worktree }
    }
    if (effect.state) this.applySubagentState(child, effect.state, changes, nextInfo, now)
    changes.subagent = nextInfo
    this.update(child, changes)
    this.persist(child)
    this.touch(child.id)
  }

  private applySubagentState(
    child: Live,
    state: SubagentState,
    changes: Partial<SessionView>,
    info: NonNullable<SessionView['subagent']>,
    now: number,
  ): void {
    switch (state.kind) {
      case 'running':
      case 'requires_action':
        if (child.unloadTimer) {
          clearTimeout(child.unloadTimer)
          child.unloadTimer = null
        }
        if (!child.childRunning) child.childStartedAt = now
        child.childRunning = true
        info.stateKnown = true
        changes.status =
          state.kind === 'requires_action' || child.permissions.size > 0
            ? 'awaiting_permission'
            : 'running'
        changes.error = null
        changes.updatedAt = now
        break
      case 'idle': {
        const startedAt = child.childStartedAt
        child.childRunning = false
        child.childStartedAt = null
        info.stateKnown = true
        info.stopReason = state.stopReason
        changes.updatedAt = now
        if (state.error) {
          changes.status = 'failed'
          changes.error = state.error
        } else {
          changes.status = child.permissions.size > 0 ? 'awaiting_permission' : 'ready'
          changes.error = null
        }
        // A replay reports work the totals already hold.
        if (state.tokens && !child.replaying) {
          const usage = child.thread.session.usage
          changes.usage = {
            used: usage?.used ?? 0,
            size: usage?.size ?? 0,
            cost: usage?.cost ?? null,
            tokens: addTokenTotals(usage?.tokens ?? null, state.tokens),
          }
        }
        if (startedAt !== null && isStopReason(state.stopReason) && !child.replaying) {
          this.closeOpenEntries(child)
          this.emit(child, [
            {
              op: 'entry.add',
              entry: {
                kind: 'turn_end',
                id: this.nextId(child),
                stopReason: state.stopReason,
                durationMs: now - startedAt,
                after: agentEntryBefore(child.thread),
              },
            },
          ])
        }
        if (startedAt !== null && !child.replaying) {
          this.deps.events.subagentEnded?.(child.id)
        }
        if (!child.replaying && !this.inFront(child.id)) child.unread = true
        if (!child.replaying && harnessOf(child.record.agentId) === 'antigravity') {
          // 仅统计在当前 agy 进程周期内实际运行过并刚结束的子代理，避免静态历史登记误触发热回收。
          if (startedAt !== null && child.record.acpSessionId) {
            const root = this.rootOf(child)
            if (root && root !== child) {
              root.agyCompletedSubagentIds.add(child.record.acpSessionId)
              this.refreshRelease(root)
            }
          }
          // 推迟到当前 applySubagent 完成 update/persist 后触发落盘与按需卸载。
          queueMicrotask(() => {
            if (this.live.get(child.id) !== child) return
            this.checkpoint(child, { final: true })
            this.scheduleSubagentUnload(child)
          })
        }
        break
      }
      case 'unknown':
      case 'cleared':
        info.stateKnown = false
        break
    }
  }

  /** 判断指定 agy 子代理是否已在宿主索引中登记（无论当前是否驻留活跃内存）。 */
  private hasStoredSubagent(agentId: AgentId, acpSessionId: string): boolean {
    if (!acpSessionId) return false
    const found = this.findByAcp(agentId, acpSessionId)
    return found !== undefined && found.origin === 'subagent' && this.records.has(found.id)
  }

  /**
   * 当历史已卸载的 agy 子代理被父会话重新唤醒前，仅把这单个子代理从本地 threads SQLite
   * 恢复到活跃内存并重新绑定连接，保证既有历史条目与位置指针连续不丢失。
   */
  private async prepareSubagentLive(parent: Live, acpSessionId: string): Promise<void> {
    if (!acpSessionId) return
    const record = this.findByAcp(parent.record.agentId, acpSessionId)
    if (!record || record.origin !== 'subagent') return
    const existing = this.live.get(record.id)
    if (existing) {
      if (existing.unloadTimer) {
        clearTimeout(existing.unloadTimer)
        existing.unloadTimer = null
      }
      if (parent.connection && existing.connection !== parent.connection) {
        this.attach(existing, parent.connection)
      }
      return
    }
    let pending = this.preparingSubagents.get(record.id)
    if (!pending) {
      pending = (async () => {
        const stored = await this.readThread(record)
        if (this.live.has(record.id) || !this.records.has(record.id)) return
        const child = this.makeLive(record, true, 'ready')
        child.unread = false
        if (stored) this.fill(child, stored)
        if (parent.connection) this.attach(child, parent.connection)
      })().finally(() => this.preparingSubagents.delete(record.id))
      this.preparingSubagents.set(record.id, pending)
    }
    await pending
  }

  /** 判断一个已结束的 agy 子代理当前是否满足安全卸载出宿主活跃内存的条件。 */
  private canUnloadSubagent(child: Live): boolean {
    if (!this.deps.threads || this.stopped) return false
    if (this.live.get(child.id) !== child) return false
    if (child.record.origin !== 'subagent' || harnessOf(child.record.agentId) !== 'antigravity') {
      return false
    }
    if (!child.saved || child.closing || child.replaying || child.partial) return false
    if (child.childRunning || child.permissions.size > 0) return false
    const { status } = child.thread.session
    if (status === 'running' || status === 'starting' || status === 'awaiting_permission') {
      return false
    }
    if (this.inFront(child.id) || this.watchers.has(child.id)) return false
    return true
  }

  /** 为已结束且无人观看的 agy 子代理排期执行落盘卸载，避免常驻宿主内存。 */
  private scheduleSubagentUnload(child: Live, delayMs = this.timings.unloadSubagentMs): void {
    if (!this.canUnloadSubagent(child)) return
    if (child.unloadTimer) clearTimeout(child.unloadTimer)
    child.unloadTimer = setTimeout(
      () => {
        child.unloadTimer = null
        void this.unloadSubagent(child)
      },
      Math.max(0, delayMs),
    )
    child.unloadTimer.unref?.()
  }

  /** 先确认最新状态与历史已写入 threads SQLite，再将该子代理从活跃内存卸载（保留索引记录）。 */
  private async unloadSubagent(child: Live): Promise<void> {
    if (!this.canUnloadSubagent(child)) return
    this.persist(child)
    this.checkpoint(child, { final: true })
    const saved = await child.lastWrite.catch(() => false)
    if (!saved) return
    if (!this.canUnloadSubagent(child)) return
    // 若等待写盘期间又有新脏数据进来，留给下一轮落盘再卸，避免丢数据。
    if (this.hasChanges(child)) {
      this.scheduleSubagentUnload(child)
      return
    }
    this.dropLive(child)
    this.touch(child.id)
  }

  // Watching and showing. A renderer keeps a few recent sessions watched, so switching back is
  // instant; only the one it shows in front counts as seen.

  private inFront(sessionId: string): boolean {
    for (const shown of this.shown.values()) if (shown.has(sessionId)) return true
    return (this.deps.showingPorts?.(sessionId).length ?? 0) > 0
  }

  watch(sessionId: string, portId: string): void {
    const { id } = this.recordOf(sessionId) // rejects an unknown session
    let ports = this.watchers.get(sessionId)
    if (!ports) {
      ports = new Set()
      this.watchers.set(sessionId, ports)
    }
    ports.add(portId)
    this.tellViewers(id, [portId])
    const live = this.live.get(id)
    if (live) this.refreshContext(live)
  }

  /** The ports that show the session in front now. */
  showing(sessionId: string): string[] {
    const ports = new Set<string>()
    for (const [portId, shown] of this.shown) if (shown.has(sessionId)) ports.add(portId)
    const extra = this.deps.showingPorts?.(sessionId)
    if (extra) for (const portId of extra) ports.add(portId)
    return [...ports]
  }

  /** The ports that watch or show the session now, each listed once. */
  audience(sessionId: string): string[] {
    return [...new Set([...(this.watchers.get(sessionId) ?? []), ...this.showing(sessionId)])]
  }

  /** Tells the ports that watch a session, or `to`, who has it in front. */
  private tellViewers(sessionId: string, to?: readonly string[]): void {
    const showing = this.showing(sessionId)
    const ports = to ?? [...new Set([...(this.watchers.get(sessionId) ?? []), ...showing])]
    if (ports.length > 0) this.deps.events.viewers(sessionId, showing, ports)
  }

  unwatch(sessionId: string, portId: string): void {
    const ports = this.watchers.get(sessionId)
    if (!ports?.delete(portId)) return
    if (ports.size === 0) {
      this.watchers.delete(sessionId)
      const live = this.live.get(sessionId)
      if (live) this.scheduleSubagentUnload(live)
    }
  }

  /**
   * The sessions a port shows in front, one per pane in view: each one entering or leaving was
   * seen until now. An id the host does not know is skipped, since a session can go between the
   * renderer's call and this answer.
   */
  show(sessionIds: readonly string[], portId: string): void {
    const previous = this.shown.get(portId)
    const next = new Set<string>()
    for (const id of sessionIds) {
      if (this.records.has(id)) next.add(this.recordOf(id).id)
    }
    if (previous && previous.size === next.size && [...next].every((id) => previous.has(id))) return
    if (next.size === 0) this.shown.delete(portId)
    else this.shown.set(portId, next)
    const changed = new Set([...(previous ?? []), ...next])
    for (const id of changed) {
      if (previous?.has(id) && next.has(id)) continue
      this.syncShown(id)
    }
    this.followShown([...next].filter((id) => !previous?.has(id)))
  }

  /** Updates viewers, read timestamp, and idle timers when who shows `sessionId` changes. */
  syncShown(sessionId: string): void {
    if (!this.has(sessionId)) return
    const record = this.recordOf(sessionId)
    this.tellViewers(sessionId)
    this.markViewed(sessionId, record)
    const live = this.live.get(sessionId)
    if (!live) return
    live.hiddenSince = this.inFront(live.id) ? null : this.now()
    if (this.inFront(live.id)) {
      if (live.unloadTimer) {
        clearTimeout(live.unloadTimer)
        live.unloadTimer = null
      }
      this.refreshContext(live)
    } else {
      this.scheduleSubagentUnload(live)
    }
    this.refreshRelease(live)
  }

  /** The Claude Code sessions a port shows in front, which a program outside Kettu may share. */
  private sharedShown(): string[] {
    const ids = new Set<string>()
    for (const shown of this.shown.values()) {
      for (const id of shown) {
        const record = this.records.get(id)
        if (record && this.sharedOutside(record)) ids.add(id)
      }
    }
    return [...ids]
  }

  /**
   * Keeps an eye on the Claude Code sessions in front while any is: a pass looks for a program
   * outside Kettu that holds one, and the sessions just shown also for what such a program wrote.
   */
  private followShown(entered: readonly string[]): void {
    const shown = this.sharedShown()
    if (shown.length === 0) {
      if (this.followTimer) clearInterval(this.followTimer)
      this.followTimer = null
      return
    }
    this.followTimer ??= setInterval(() => void this.followPass(), FOLLOW_MS)
    void this.followPass(new Set(entered))
  }

  private async followPass(entered: ReadonlySet<string> = new Set()): Promise<void> {
    if (this.following || this.stopped) return
    this.following = true
    try {
      for (const id of this.sharedShown()) {
        await this.followOutside(id, entered.has(id)).catch((error: unknown) => {
          this.deps.diagnostics.log(
            'warn',
            `Could not follow session ${id} outside Kettu: ${(error as Error).message}`,
          )
        })
      }
    } finally {
      this.following = false
    }
  }

  /**
   * A shown session's side of sharing with a program outside Kettu. While one holds it, the
   * session says so and lets its own agent go; once it lets go, or when the session is first
   * shown, what it wrote comes into the thread.
   */
  private async followOutside(sessionId: string, entered: boolean): Promise<void> {
    const record = this.records.get(sessionId)
    if (!record) return
    const live = this.live.get(sessionId)
    const held = live?.thread.session.heldOutside === true
    const holding = await this.heldBy(record)
    if (holding && !held) {
      if (live?.connection && this.holdReason(live) === null) {
        // Its Claude Code holds a copy of the conversation the other program is about to change.
        await this.closeAll([...this.descendants(live.id, 'subagent'), live.record], true)
        await this.revive(sessionId)
      } else if (live) {
        this.update(live, { heldOutside: true })
      } else {
        await this.revive(sessionId)
      }
      return
    }
    if (holding) return
    if (live && held) this.update(live, { heldOutside: false })
    if (!entered && !held) return
    if (!(await this.writtenOutside(record))) return
    if (!live) {
      await this.revive(sessionId)
    } else if (this.holdReason(live) === null) {
      await this.closeAll([...this.descendants(live.id, 'subagent'), live.record], true)
      await this.revive(sessionId)
    }
  }

  portClosed(portId: string): void {
    const slot = this.preparedSlots.get(portId)
    for (const live of [slot?.current, slot?.next]) if (live) void this.dropPrepared(live)
    this.preparedSlots.delete(portId)
    const shown = this.shown.get(portId)
    this.shown.delete(portId)
    for (const [sessionId, ports] of this.watchers) {
      if (ports.delete(portId) && ports.size === 0) this.watchers.delete(sessionId)
    }
    for (const sessionId of shown ?? []) if (this.has(sessionId)) this.tellViewers(sessionId)
    // What was given back to the port goes to whichever window or device asks next.
    const orphaned = new Set<string | null>()
    for (const message of this.returned) {
      if (message.portId !== portId) continue
      delete message.portId
      orphaned.add(message.sessionId)
    }
    for (const sessionId of orphaned) this.deps.events.returned(sessionId)
    for (const live of this.live.values()) {
      for (const [itemId, queuedBy] of live.queuedBy) {
        if (queuedBy === portId) live.queuedBy.delete(itemId)
      }
    }
    // A desktop app's page asked these; with its port gone no answer can come.
    const prefix = `${portId}:`
    for (const key of [...this.originRequests.keys()]) {
      if (key.startsWith(prefix)) {
        this.browserOriginSettled(Number(key.slice(prefix.length)), 'timeout', portId)
      }
    }
  }

  private markViewed(sessionId: string, record: SessionRecord): void {
    this.deps.events.seen(sessionId)
    record.lastViewedAt = this.now()
    const live = this.live.get(sessionId)
    if (live) {
      live.unread = false
      live.errorSeen = true
    }
    if (this.records.has(sessionId)) this.saveIndex()
    this.touch(sessionId)
  }

  // Creating, opening and recovering.

  /** Without a `projectPath`, the session gets a scratch folder of its own. */
  /**
   * Without a `projectPath`, the session gets a scratch folder of its own. `portId` is the window
   * that sent the first message, whose draft a failed start hands it back to; the session tools
   * start sessions with no window and none.
   */
  async create(
    params: {
      agentId: AgentId
      projectPath: string | null
      parentId?: string
      options?: Record<string, string | boolean>
      prompt?: UserContent[]
      preparedId?: string
      /** The session whose agent started it through the session tools. */
      startedBy?: string
      /** What the mode of a session an agent starts is held to. */
      startedMode?: { starter: ModeRank | null; wanted: string | null }
      /** Server-side host identity of the parent session when started across hosts. */
      parentHostId?: string
      /** Server-side host identity where the child session will execute. */
      targetHostId?: string
      /** Whose prompt the first message is, when another session's agent sends it. */
      from?: FromSession
      /** The paired device that sent the first message. */
      device?: FromDevice
      /** Its title, when another session's agent starts it; the prompt's first line otherwise. */
      title?: string
      /** Optional BCP 47 UI language tag of the client sending the first message. */
      language?: string
      /** A new worktree to work in, cut from `base`; a sub-session takes its parent's instead. */
      worktree?: { base: string; branch?: string; repositories?: string[] }
      /** A role to start as, by its reference. */
      role?: string
      /** Permission ceiling enforced on this session (e.g. remote Bot work sessions). */
      scope?: PermissionScope
      /** Optional owner-only permission preset for remote Bot work sessions (`bot.sourceKind === 'main'`). */
      permissionMode?: WorkflowPermissionMode | null
      /** Bot ownership metadata for remote Bot work sessions (`origin: 'bot_work'`). */
      bot?: BotSessionRef
      /** Set false to skip adding the folder to the main sidebar project list (used by Bot extra folders). */
      registerProject?: boolean
      /** Cross-host starter reference marking this session as a leaf node (max hop depth = 1). */
      remoteStartedBy?: RemoteStarterRef
    },
    portId?: string,
  ): Promise<SessionSummary> {
    const { agents, projects, scratch } = this.deps
    if (!agents.has(params.agentId))
      throw invalidParams(t('agent.unknown', { agent: params.agentId }))
    agents.assertEnabled(params.agentId)
    // Before a prepared session is taken over, so a refused prompt leaves it prepared. What
    // another session's agent sends is no command of the user's.
    let prompt = params.prompt && this.hydrate(params.prompt)
    let commandTools: CommandNeeds | null = null
    let commandRun: CommandRun | null = null
    if (prompt && params.from === undefined && params.startedBy === undefined) {
      const own = this.live.get(params.preparedId ?? '')?.thread.session.commands ?? []
      const found = await this.commandContent(params.agentId, null, own, prompt)
      prompt = found.content
      commandTools = found.fresh
      commandRun = found.run
    }
    const role = params.role === undefined ? null : await this.resolveRole(params.role)
    const roleTools = role ? this.deps.commands?.extra(params.agentId, role.needs) : undefined
    // A prepared session's agent already works in its folder (the project's or its parent's
    // worktree), so a new worktree starts anew, and it is attached already, so a command that
    // names more tools or a role starts anew too. When the user sends before `sessions.prepare`
    // has answered the window, adopt the matching in-flight prepared session for this port instead
    // of launching a duplicate cold session concurrently.
    const preparedCandidate =
      !commandTools && !role ? this.preparedCandidateForCreate(params, portId) : null
    if (preparedCandidate) {
      const adopted = await this.adopt({
        agentId: params.agentId,
        preparedId: preparedCandidate.preparedId,
        parentId: params.parentId,
        prompt,
        device: params.device,
        language: params.language,
        ...(preparedCandidate.explicit ? {} : { options: params.options }),
      })
      if (adopted) return adopted
    }
    if (params.bot !== undefined && params.parentId !== undefined) {
      throw invalidParams('Bot work sessions cannot specify parentId')
    }
    if (params.projectPath === null && params.parentId !== undefined) {
      throw invalidParams(t('session.subSessionProject'))
    }
    const projectPath =
      params.projectPath === null
        ? await scratch.create()
        : await projects.resolveDirectory(params.projectPath)
    if (params.parentId !== undefined) {
      const parent = this.recordOf(params.parentId)
      if (!samePath(parent.projectPath, projectPath, this.deps.platform)) {
        throw invalidParams(t('session.subSessionProject'))
      }
    }
    if (!scratch.contains(projectPath) && params.registerProject !== false) {
      await projects.add(projectPath)
    }
    const projectOwner =
      params.parentId !== undefined
        ? (this.recordOf(params.parentId).projectOwner ?? this.projectOwnerOf(projectPath))
        : this.projectOwnerOf(projectPath)
    const ownerBotTier = params.bot?.sourceKind === 'main' ? (params.permissionMode ?? null) : null
    let worktree: WorktreeRecord | undefined
    let newWorktree = false
    if (params.parentId !== undefined) {
      const inherited = this.recordOf(params.parentId).worktree
      if (inherited) worktree = cloneWorktreeRecord(inherited)
    } else if (params.bot !== undefined) {
      const botLevel: BotGrantLevel =
        ownerBotTier !== null
          ? 'full'
          : params.scope
            ? grantLevelOfScope(params.scope.level)
            : 'read'
      if (botWorktreeForLevel(botLevel, { extraFolder: params.registerProject === false })) {
        const text = params.title?.trim() || (prompt && fallbackTitle(prompt)) || ''
        worktree = await this.createBotWorktree(projectPath, text)
        newWorktree = worktree !== undefined
      }
    } else if (params.worktree !== undefined) {
      if (scratch.contains(projectPath)) {
        throw invalidParams(t('session.worktreeNeedsRepo'))
      }
      const request: Parameters<WorktreeManager['create']>[1] = {
        base: params.worktree.base,
        ...(params.worktree.branch === undefined ? {} : { branch: params.worktree.branch }),
        ...(params.worktree.repositories === undefined
          ? {}
          : { repositories: params.worktree.repositories }),
        text: (prompt && fallbackTitle(prompt)) ?? '',
      }
      worktree = await this.createWorktree(projectPath, request, params, prompt ?? null)
      newWorktree = true
    }
    const now = this.now()
    const givenTitle = params.title?.trim() ? params.title : null
    const folders = worktree
      ? undefined
      : params.parentId !== undefined
        ? (this.recordOf(params.parentId).folders ??
          (await this.sessionFoldersOf(projectPath, projectOwner)))
        : await this.sessionFoldersOf(projectPath, projectOwner)
    const record: SessionRecord = {
      id: randomUUID(),
      agentId: params.agentId,
      acpSessionId: '',
      projectPath,
      ...(projectOwner ? { projectOwner } : {}),
      ...(folders && folders.length > 1 ? { folders: [...folders] } : {}),
      ...(worktree ? { worktree } : {}),
      title: givenTitle,
      ...(givenTitle === null
        ? {}
        : { titleSource: params.bot ? ('written' as const) : ('given' as const) }),
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      parentId: params.parentId ?? null,
      origin: params.bot ? 'bot_work' : 'user',
      ...(params.bot ? { bot: params.bot } : {}),
      description: null,
      branch: worktree?.branch ?? null,
    }
    if (params.startedBy !== undefined) record.startedBy = params.startedBy
    if (params.remoteStartedBy !== undefined) record.remoteStartedBy = params.remoteStartedBy
    const kept = joinNeeds(commandTools, roleTools)
    if (kept) record.commandTools = kept
    if (role) record.role = sessionRole(role)
    const options = params.options ?? {}
    await agents.syncExternalConfig?.(params.agentId, projectPath)
    const live = this.makeLive(record, false, 'starting')
    live.unread = false
    live.used = true
    if (params.language !== undefined) live.titleLanguage = params.language
    const rawRequestedMode =
      params.bot?.sourceKind === 'main' && typeof options.mode === 'string' ? options.mode : null
    if (params.bot && ownerBotTier !== null) {
      this.configureScopedOrTieredPermission(live, {
        agentId: params.agentId,
        scope: params.scope ?? { level: 'edit', web: false },
        permissionMode: ownerBotTier,
        requestedMode: rawRequestedMode,
      })
    } else if (params.scope) {
      this.configureScopedOrTieredPermission(live, {
        agentId: params.agentId,
        scope: params.scope,
        permissionMode: null,
        requestedMode: rawRequestedMode,
      })
    }
    if (params.startedMode) {
      live.startedMode = this.resolveStartedHold(
        { ...params, startedMode: params.startedMode },
        projectPath,
      )
    }
    // The message shows at once and goes out as the session's first turn, so it never enters the
    // index without it.
    if (prompt) {
      const from = params.from ?? (params.bot ? this.botWorkFromSession(params.bot) : undefined)
      live.first = {
        content: prompt,
        entryId: this.addPrompt(
          live,
          prompt,
          now,
          from,
          params.device,
          undefined,
          undefined,
          params.language,
        ),
        ...(from ? { from } : {}),
        ...(params.device ? { device: params.device } : {}),
        ...(portId === undefined ? {} : { portId }),
      }
      if (commandTools && commandRun) this.noteCommandTools(live, commandRun.name, commandTools)
    }
    if (role) this.noteRole(live, role.title, roleTools)
    this.touch(live.id)
    if (newWorktree && worktree) this.prepareWorktree(projectPath, worktree)
    try {
      // As a prepared session starts: remembered values (including last-used permission mode),
      // then any explicit Settings > Agents start mode, then parent-inherited mode for child
      // sub-sessions, then the referenced prepared session's effective options when it could not
      // be adopted, under what the caller picked explicitly. Scoped sessions never inherit Full
      // access or override their asking mode from global defaults, and tool-/plugin-started
      // sessions carry only their explicit options so stale remembered model_config values (such
      // as a removed Codex speed tier) never leak in and block auto-start.
      if (params.scope || params.bot) {
        const base = {
          ...this.deps.options?.rememberedOf(params.agentId),
          ...options,
        }
        if (params.bot) {
          const explicitModel =
            typeof options.model === 'string' && options.model ? options.model : null
          const explicitEffort =
            typeof options.thought_level === 'string' && options.thought_level
              ? options.thought_level
              : null
          const built = this.buildBotStartOptions(params.agentId, base, {
            model: explicitModel,
            effort: explicitEffort,
          })
          if (built.explicitCategories.size > 0) {
            live.explicitStartCategories = built.explicitCategories
          }
          live.startValues = this.scopedStartValues(params.agentId, built.values)
        } else {
          live.startValues = this.scopedStartValues(params.agentId, base)
        }
        const harness = harnessOf(params.agentId)
        if (!isRanked(harness) && rawRequestedMode !== null && ownerBotTier !== null) {
          const modeOptId = Object.keys(options).find((k) => options[k] === rawRequestedMode)
          if (modeOptId) live.startValues[modeOptId] = rawRequestedMode
        }
      } else if (params.startedBy !== undefined) {
        live.startValues = {
          ...this.startModeOf(params.agentId),
          ...options,
        }
      } else {
        const remembered = this.deps.options?.rememberedOf(params.agentId) ?? {}
        const startMode = this.startModeOf(params.agentId)
        const inherited =
          params.parentId !== undefined
            ? await this.inheritedParentModeOf(params.parentId, params.agentId)
            : {}
        const preparedOptions = this.preparedOptionsOf(params, projectPath, options, portId)
        live.startValues = {
          ...remembered,
          ...startMode,
          ...inherited,
          ...preparedOptions,
          ...options,
        }
        const modeIds = this.modeOptionIdsOf(params.agentId)
        const rememberedModes = new Set<string>()
        const inheritedModes = new Set<string>()
        const skipRemember = new Set<string>()
        for (const id of Object.keys(remembered)) {
          if (
            modeIds.has(id) &&
            !(id in startMode) &&
            !(id in inherited) &&
            !(id in preparedOptions) &&
            !(id in options)
          ) {
            rememberedModes.add(id)
            skipRemember.add(id)
          }
        }
        for (const id of Object.keys(startMode)) {
          if (!(id in inherited) && !(id in preparedOptions) && !(id in options)) {
            skipRemember.add(id)
          }
        }
        for (const id of Object.keys(inherited)) {
          if (!(id in preparedOptions) && !(id in options)) {
            inheritedModes.add(id)
            skipRemember.add(id)
          } else if (
            !(id in options) ||
            (params.preparedId !== undefined && options[id] === inherited[id])
          ) {
            skipRemember.add(id)
          }
        }
        if (rememberedModes.size > 0) live.rememberedModeKeys = rememberedModes
        if (inheritedModes.size > 0) live.inheritedModeKeys = inheritedModes
        if (skipRemember.size > 0) live.skipRememberKeys = skipRemember
      }
      await this.startNew(live)
    } catch (error) {
      if (!(error instanceof HostError && error.code === 'auth_required')) {
        // Gone is dropped already; nothing left to show, so its message stays in its draft.
        const removed =
          error instanceof HostError &&
          error.code === 'not_found' &&
          (error.data as { reason?: unknown } | undefined)?.reason === REMOVED_WHILE_STARTING
        // The window that sent the message has gone, so the host keeps it for the next one.
        if (prompt && portId !== undefined && !removed && !this.deps.portOpen(portId)) {
          this.returned.push({ sessionId: null, content: prompt, at: this.now() })
          this.saveReturned()
          const ids = attachmentIds(prompt)
          if (ids.length > 0) this.deps.attachments?.held(ids)
          this.deps.events.returned(null)
        }
        // A session closed or deleted while it started is already dropped.
        if (this.live.get(live.id) === live) this.dropLive(live)
        this.forget(live.id)
        if (newWorktree && worktree) {
          this.deps.worktrees?.stop(worktree.path)
          this.dropBranchName(worktree.path)
          void this.discardWorktree(projectPath, worktree)
        }
        throw error
      }
    }
    return this.summary(live.id)
  }

  /** Names the task's branch before it is saved or any step uses it. */
  async createTaskWorktree(
    projectPath: string,
    request: Parameters<WorktreeManager['create']>[1],
    first: { agentId: AgentId; options: Record<string, string | boolean> },
  ): Promise<WorktreeRecord> {
    const message: UserContent[] = [{ type: 'text', text: request.text }]
    const worktree = await this.createWorktree(
      projectPath,
      { ...request, text: fallbackTitle(message) ?? '' },
      first,
      message,
    )
    await this.finishBranchName(projectPath, worktree)
    return worktree
  }

  /**
   * A workflow step's session: top-level with `origin: 'task'`, in its task's folder. Applies any
   * task-level permission policy safely to this step's harness (without polluting global remembered
   * agent modes), or holds to the default non-full-access start mode when none was inherited/chosen.
   * Kettu answers requests inside the step's scope while working. The step's prompt goes first.
   * A worktree it is handed is the task's: removing the session never removes it.
   */
  async createStep(params: TaskStepStart): Promise<SessionSummary> {
    const { agents, projects } = this.deps
    if (!agents.has(params.agentId))
      throw invalidParams(t('agent.unknown', { agent: params.agentId }))
    agents.assertEnabled(params.agentId)
    const projectPath = await projects.resolveDirectory(params.projectPath)
    const role = params.role === undefined ? null : await this.resolveRole(params.role)
    const roleTools = role ? this.deps.commands?.extra(params.agentId, role.needs) : undefined
    const now = this.now()
    const worktree = params.worktree ? cloneWorktreeRecord(params.worktree) : undefined
    if (worktree) delete worktree.pending
    const record: SessionRecord = {
      id: randomUUID(),
      agentId: params.agentId,
      acpSessionId: '',
      projectPath,
      ...(worktree ? { worktree } : {}),
      title: params.title,
      titleSource: 'given',
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      parentId: null,
      origin: 'task',
      task: { ...params.task },
      description: null,
      branch: null,
    }
    const kept = joinNeeds(null, roleTools)
    if (kept) record.commandTools = kept
    if (role) record.role = sessionRole(role)
    const live = this.makeLive(record, false, 'starting')
    live.unread = false
    live.used = true
    const permission = params.permission ?? null
    live.taskPermission = permission ? { ...permission } : null
    live.stepFallbackPrompt = params.fallbackPrompt ?? null
    if (permission) live.record.permissionPolicy = { ...permission }
    if (permission) {
      const harness = harnessOf(params.agentId)
      const resolved = resolveWorkflowStepPermission({
        policy: permission,
        targetAgentId: params.agentId,
        allowFullAccess: this.allowsAgentFullAccess(params.agentId),
      })
      if (isRanked(harness)) {
        if (resolved.mode !== null) {
          const rank = modeRank(harness, resolved.mode.value) ?? 1
          live.startedMode = {
            starter: rank,
            wanted: resolved.mode.value,
            scope: 'same-scope',
            ceiling: rank,
          }
        } else {
          live.startedMode = { starter: null, wanted: null, scope: 'cross-scope', ceiling: null }
        }
      } else if (harness === 'pi') {
        live.startedMode = null
        live.sessionAlwaysAllow = resolved.fullAccess
        if (resolved.fullAccess) live.record.sessionAlwaysAllow = true
      } else {
        live.startedMode = null
      }
    } else {
      live.startedMode = { starter: null, wanted: null, scope: 'cross-scope', ceiling: null }
    }
    const content: UserContent[] = [{ type: 'text', text: params.prompt }]
    // The step's prompt is Kettu's, written from the workflow, not the user's.
    const entryId = this.addPrompt(live, content, now, undefined, undefined, undefined, true)
    live.first = { content, entryId, kettu: true }
    if (role) this.noteRole(live, role.title, roleTools)
    this.touch(live.id)
    this.deps.task?.current?.sessionCreated(live.id, params.task)
    if (worktree && params.prepare) this.prepareWorktree(projectPath, worktree)
    try {
      live.startValues = { ...this.scopedStartValues(params.agentId, params.options) }
      await this.startNew(live)
    } catch (error) {
      if (this.live.get(live.id) === live) {
        this.dropLive(live)
        this.forget(live.id)
      }
      throw error
    }
    return this.summary(live.id)
  }

  /** Whether a workflow step session lacks Kettu MCP and reports via structured text. */
  usesStructuredReport(sessionId: string): boolean {
    const live = this.live.get(sessionId)
    if (live) return live.stepStructuredReport
    const record = this.records.get(sessionId)
    if (!record || !this.deps.mcp) return false
    const status = this.deps.agents.status(record.agentId)
    return status.kettuServer?.runs === false || status.capabilities?.mcpHttp === false
  }

  /**
   * The user's answer on a card the session's thread shows, such as Do it here on a workflow's:
   * the agent gets it, but it is no bubble of the user's, since the card already says it.
   */
  async sendCardAnswer(sessionId: string, text: string): Promise<void> {
    const live = await this.revive(sessionId)
    this.sendForUser(live, text, { approval: true })
  }

  /**
   * Kettu's own message to a session, such as a step's prompt or reminder: sent now or queued.
   * `due` is asked again when it would go out, and the message is dropped unsent once it says no.
   * When `options.wakeInterruptible` is set and the active turn is blocked only in an interruptible
   * wait (such as clock.sleep), Kettu wakes/steers it immediately instead of deadlocking in queue.
   */
  async sendFromKettu(
    sessionId: string,
    text: string,
    due?: () => boolean,
    options?: StepSendOptions,
  ): Promise<StepSendDelivery> {
    const content: UserContent[] = [{ type: 'text', text }]
    const live = await this.revive(sessionId)
    const { status, queue, queuePaused } = live.thread.session
    if (canSend(status) && (queue.length === 0 || queuePaused)) {
      if (due && !due()) return 'dropped'
      this.sendPrompt(live, content, undefined, undefined, undefined, undefined, true)
      return 'sent'
    }
    if (!canSend(status) && status !== 'running' && status !== 'awaiting_permission') {
      throw busyError(status)
    }
    if (due && !due()) return 'dropped'
    const id = randomUUID()
    const meta: KettuQueuedMeta = {
      ...(due ? { due } : {}),
      ...(options?.wakeInterruptible ? { wakeInterruptible: true } : {}),
      ...(options?.onDelivered ? { onDelivered: options.onDelivered } : {}),
      ...(options?.onDropped ? { onDropped: options.onDropped } : {}),
    }
    if (Object.keys(meta).length > 0) live.kettuQueued.set(id, meta)
    this.update(live, { queue: [...queue, { id, content, at: this.now(), kettu: true }] })
    this.persist(live)
    this.touch(live.id)
    this.dropStaleKettuPrefix(live)
    const front = live.thread.session.queue[0]
    if (front?.id !== id) return 'queued'
    if (!live.thread.session.queuePaused && this.canAutoSteer(live)) {
      return await this.wakeQueuedItem(live, id, true)
    }
    if (options?.wakeInterruptible && this.canWakeInterruptible(live)) {
      return await this.wakeQueuedItem(live, id, false)
    }
    return 'queued'
  }

  /**
   * A routine's run's session: created as `sessions.create` creates one, but top-level with
   * `origin: 'routine'`, in the routine's folder, in the mode its scope names, with the
   * routine's prompt as its first message.
   */
  async createRun(params: RoutineSessionStart): Promise<SessionSummary> {
    const { agents, projects, scratch } = this.deps
    if (!agents.has(params.agentId))
      throw invalidParams(t('agent.unknown', { agent: params.agentId }))
    agents.assertEnabled(params.agentId)
    const projectPath = await projects.resolveDirectory(params.projectPath)
    if (!scratch.contains(projectPath)) await projects.add(projectPath)
    let worktree: WorktreeRecord | undefined
    let newWorktree = false
    const shouldBotWorktree =
      params.bot !== undefined &&
      params.worktree !== false &&
      botWorktreeForLevel(grantLevelOfScope(params.scope.level))
    if (shouldBotWorktree) {
      worktree = await this.createBotWorktree(
        projectPath,
        params.worktreeText ?? params.routine.routineId,
      )
      newWorktree = worktree !== undefined
    }
    const now = this.now()
    const projectOwner = this.projectOwnerOf(projectPath)
    const record: SessionRecord = {
      id: randomUUID(),
      agentId: params.agentId,
      acpSessionId: '',
      projectPath,
      ...(projectOwner ? { projectOwner } : {}),
      ...(worktree ? { worktree } : {}),
      title: null,
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      parentId: null,
      origin: 'routine',
      routine: params.routine,
      ...(params.bot ? { bot: params.bot } : {}),
      ...(params.allowSubsessions ? { routineAllowSubsessions: true } : {}),
      description: null,
      branch: worktree?.branch ?? null,
    }
    const live = this.makeLive(record, false, 'starting')
    live.unread = false
    live.used = true
    if (params.permissionMode) {
      this.configureScopedOrTieredPermission(live, {
        agentId: params.agentId,
        scope: params.scope,
        permissionMode: params.permissionMode,
        requestedMode: null,
      })
    } else {
      live.routineMode = params.mode
      live.routineScope = params.scope
    }
    const content: UserContent[] = [{ type: 'text', text: params.prompt }]
    live.first = { content, entryId: this.addPrompt(live, content, now) }
    this.touch(live.id)
    if (newWorktree && worktree) this.prepareWorktree(projectPath, worktree)
    // The run knows its session before anything goes out, so a permission request has somewhere
    // to go from its first moment.
    this.deps.routine?.current?.sessionCreated(live.id, params.routine)
    try {
      live.startValues = params.options
      await this.startNew(live)
    } catch (error) {
      if (this.live.get(live.id) === live) {
        this.dropLive(live)
        this.forget(live.id)
      }
      if (newWorktree && worktree) {
        this.deps.worktrees?.stop(worktree.path)
        this.dropBranchName(worktree.path)
        void this.discardWorktree(projectPath, worktree)
      }
      throw error
    }
    return this.summary(live.id)
  }

  /**
   * Removes and returns the messages kept for a session, or for every one when `sessionId` is
   * undefined, oldest first, but those held for another port; a taken one is gone.
   */
  takeReturned(sessionId?: string | null, portId?: string): ReturnedMessage[] {
    const taken = (message: (typeof this.returned)[number]) =>
      (sessionId === undefined || message.sessionId === sessionId) &&
      (message.portId === undefined || message.portId === portId)
    const messages = this.returned.filter(taken)
    if (messages.length === 0) return []
    this.returned = this.returned.filter((message) => !taken(message))
    this.saveReturned()
    return messages.map(({ sessionId, content }) => ({ sessionId, content }))
  }

  private saveReturned(): void {
    const messages = this.returned.map(({ sessionId, content, at }) => ({ sessionId, content, at }))
    this.deps.returned.save({ version: 1, messages })
  }

  // Prepared sessions: the session New session's first message will use, opened ahead of it so
  // the menu shows what the agent reports for it.

  /**
   * The window's prepared session for the agent and folder: the one it holds when it asks again
   * for the same, unless `replace`, else a new one, which replaces the window's last once it
   * answers. Resolves once `session/new` has answered and the start values are set.
   */
  async prepare(
    params: PrepareParams & { options?: Record<string, string | boolean>; replace?: boolean },
    portId: string,
  ): Promise<SessionSummary> {
    if (!this.deps.agents.has(params.agentId)) {
      throw invalidParams(t('agent.unknown', { agent: params.agentId }))
    }
    this.deps.agents.assertEnabled(params.agentId)
    const key = preparedKey(params)
    const slot = this.slotOf(portId)
    slot.refused = null
    const configFolder =
      params.projectPath === null
        ? undefined
        : await this.deps.projects.resolveDirectory(params.projectPath).catch(() => undefined)
    if (await this.deps.agents.syncExternalConfig?.(params.agentId, configFolder)) {
      slot.stale = true
    }
    const held = slot.next ?? (slot.stale ? null : slot.current)
    if (!params.replace && held?.prepared?.key === key) {
      await held.prepared.opening
      if (params.options && held.prepared && held.connection) {
        const options = params.options
        await this.serializeConfig(held.id, async () => {
          if (!held.prepared || !held.connection || held.closing) return
          await this.applyStartOptions(held, held.connection, options)
          const cleared = new Set<string>()
          for (const key of Object.keys(options)) {
            cleared.add(key)
            const peer = peerSpeedOptionId(key)
            if (peer !== null) cleared.add(peer)
          }
          held.prepared.notices = held.prepared.notices.filter((n) => !cleared.has(n.optionId))
          this.touch(held.id)
        })
      }
      return this.summary(held.id)
    }
    const live = await this.openPrepared(params, portId, key)
    if (slot.next && slot.next !== live) void this.dropPrepared(slot.next)
    slot.next = live
    try {
      await live.prepared!.opening
    } catch (error) {
      if (slot.next === live) slot.next = null
      this.noteRefused(portId, params, error)
      throw error
    }
    if (live.prepared?.adopting) {
      await live.prepared.adopting
    }
    if (slot.next === live && live.prepared) {
      const previous = slot.current
      slot.current = live
      slot.next = null
      slot.stale = false
      if (previous && previous !== live) void this.dropPrepared(previous)
    }
    return this.summary(live.id)
  }

  /**
   * Keeps a prepare the agent refused for want of a sign-in it asks no one for, as while Kettu
   * looks for a sign-in agy already holds, to open again once the agent signs in. New session
   * itself prepares again after a sign-in the agent asked the user for.
   */
  private noteRefused(portId: string, params: PrepareParams, error: unknown): void {
    if (!(error instanceof HostError) || error.code !== 'auth_required') return
    if (this.deps.agents.status(params.agentId).signIn === 'required') return
    // The window asked for another meanwhile.
    if (this.preparedSlots.get(portId)?.next) return
    this.slotOf(portId).refused = {
      agentId: params.agentId,
      projectPath: params.projectPath,
      ...(params.parentId !== undefined ? { parentId: params.parentId } : {}),
    }
  }

  /** Removes a prepared session that was not adopted; one already adopted or gone is left. */
  async discard(sessionId: string): Promise<void> {
    const live = this.live.get(sessionId)
    if (live?.prepared && !live.prepared.adopting) await this.dropPrepared(live)
  }

  private slotOf(portId: string): PreparedSlot {
    let slot = this.preparedSlots.get(portId)
    if (!slot) {
      slot = { current: null, next: null, stale: false, refused: null }
      this.preparedSlots.set(portId, slot)
    }
    return slot
  }

  private async openPrepared(
    params: PrepareParams & { options?: Record<string, string | boolean> },
    portId: string,
    key: string,
  ): Promise<Live> {
    const { projects, scratch } = this.deps
    let projectPath: string
    let worktree: WorktreeRecord | undefined
    if (params.parentId !== undefined) {
      const parent = this.recordOf(params.parentId)
      projectPath = parent.projectPath
      if (
        params.projectPath !== null &&
        !samePath(params.projectPath, projectPath, this.deps.platform)
      ) {
        throw invalidParams(t('session.subSessionProject'))
      }
      if (parent.worktree) worktree = cloneWorktreeRecord(parent.worktree)
    } else {
      projectPath =
        params.projectPath === null
          ? await scratch.create()
          : await projects.resolveDirectory(params.projectPath)
    }
    const now = this.now()
    const projectOwner =
      params.parentId !== undefined
        ? (this.recordOf(params.parentId).projectOwner ?? this.projectOwnerOf(projectPath))
        : this.projectOwnerOf(projectPath)
    const folders = worktree
      ? undefined
      : params.parentId !== undefined
        ? (this.recordOf(params.parentId).folders ??
          (await this.sessionFoldersOf(projectPath, projectOwner)))
        : await this.sessionFoldersOf(projectPath, projectOwner)
    const record: SessionRecord = {
      id: randomUUID(),
      agentId: params.agentId,
      acpSessionId: '',
      projectPath,
      ...(projectOwner ? { projectOwner } : {}),
      ...(folders && folders.length > 1 ? { folders: [...folders] } : {}),
      ...(worktree ? { worktree } : {}),
      title: null,
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      parentId: params.parentId ?? null,
      origin: 'user',
      description: null,
      branch: null,
    }
    const options = params.options ?? {}
    const live = this.makeLive(record, false, 'starting')
    live.unread = false
    const prepared: Prepared = {
      portId,
      key,
      params: {
        agentId: params.agentId,
        projectPath: params.projectPath,
        ...(params.parentId !== undefined ? { parentId: params.parentId } : {}),
      },
      openedAt: now,
      notices: [],
      opening: Promise.resolve(),
      scratch: params.projectPath === null && params.parentId === undefined,
      fullAccess: false,
      adopting: null,
      unwatch: null,
    }
    live.prepared = prepared
    prepared.opening = this.deps.agents
      .whileOpening(record.agentId, this.runPrepare(live, options))
      .catch(async (error: unknown) => {
        if (live.prepared === prepared) await this.dropPrepared(live)
        throw error
      })
    // A failure reaches the caller that waits; a replacement nobody waits for only logs it.
    prepared.opening.catch((error: unknown) => {
      if (error instanceof HostError && error.code === 'not_found') return
      this.deps.diagnostics.log(
        'warn',
        `Could not prepare a ${record.agentId} session: ${agentError(error).message}`,
      )
    })
    return live
  }

  /** `session/new` in the session's folder, then the remembered values and the window's picks. */
  private async runPrepare(live: Live, picks: Record<string, string | boolean>): Promise<void> {
    const { agentId } = live.record
    const gone = (): boolean => live.closing || this.live.get(live.id) !== live
    const runtime = await this.deps.agents.ensureReady(agentId)
    void this.removeLeftovers(runtime)
    if (gone()) throw removedWhileStarting()
    let setup
    let attach: SessionOptions
    let cwd: string
    try {
      cwd = await this.cwdOf(live)
      if (gone()) throw removedWhileStarting()
      attach = await this.attachOptions(live.id, live.record, runtime)
      const initialInherited =
        live.record.parentId !== null
          ? await this.inheritedParentModeOf(live.record.parentId, agentId)
          : {}
      const initialWanted = {
        ...this.deps.options?.rememberedOf(agentId),
        ...this.startModeOf(agentId),
        ...initialInherited,
        ...picks,
      }
      const startsFullAccess = this.startsInFullAccess(live, initialWanted)
      if (live.prepared) live.prepared.fullAccess = startsFullAccess
      if (startsFullAccess) {
        attach = { ...attach, fullAccess: true }
      }
      if (gone()) throw removedWhileStarting()
      setup = await runtime.connection.newSession(cwd, attach)
    } catch (error) {
      if (gone()) throw removedWhileStarting()
      const mapped = agentError(error)
      if (mapped.code === 'auth_required') this.deps.agents.authRequired(agentId)
      throw mapped
    }
    this.deps.prepared?.add({
      agentId,
      acpSessionId: setup.sessionId,
      cwd,
    })
    if (gone()) {
      await this.removeUnlisted(live.id, runtime, setup.sessionId)
      this.deps.prepared?.remove(agentId, setup.sessionId)
      throw removedWhileStarting()
    }
    live.record.acpSessionId = setup.sessionId
    this.noteSystemPrompt(live.record, attach, setup.sessionId)
    this.stampConfig(live.record)
    this.attach(live, runtime.connection)
    this.attachedOn(live, setup.harnessVersion, false)
    // The cache names values the session no longer lists, so it is read before it takes them.
    const cached = this.deps.options?.get(agentId)?.config ?? []
    const own = setup.config
    const replaced =
      this.deps.options?.started(
        agentId,
        own,
        pathKey(live.record.projectPath, this.deps.platform),
      ) ?? []
    if (own.length > 0)
      void this.deps.agents.noteOptionsObserved?.(agentId, live.record.projectPath)
    this.update(live, {
      acpSessionId: setup.sessionId,
      config: setup.config,
      error: null,
    })
    const remembered = this.deps.options?.rememberedOf(agentId) ?? {}
    const startMode = this.startModeOf(agentId)
    const inherited =
      live.record.parentId !== null
        ? await this.inheritedParentModeOf(live.record.parentId, agentId, own)
        : {}
    const wanted: Record<string, string | boolean> = {
      ...remembered,
      ...startMode,
      ...inherited,
      ...picks,
    }
    const modeIds = this.modeOptionIdsOf(agentId, own)
    const skipRemember = new Set<string>()
    for (const id of Object.keys(remembered)) {
      if (modeIds.has(id) && !(id in startMode) && !(id in inherited) && !(id in picks)) {
        const opt = own.find((o) => o.id === id)
        if (!opt || !isValueOf(opt, wanted[id]!)) {
          delete wanted[id]
        } else {
          skipRemember.add(id)
        }
      }
    }
    for (const id of Object.keys(startMode)) {
      if (!(id in picks)) skipRemember.add(id)
    }
    for (const id of Object.keys(inherited)) {
      if (!(id in picks)) skipRemember.add(id)
    }
    const config = await this.applyStartOptions(live, runtime.connection, wanted, {
      skipRemember,
      stop: () => gone() || runtime.connection.isClosed,
    })
    if (gone()) throw removedWhileStarting()
    if (live.prepared) {
      live.prepared.notices = [
        ...replaced.map((r) => replacedNotice(r, config, cached)),
        ...unmetValues(wanted, own, config, cached),
      ]
      this.watchPrepared(live)
    }
    this.update(live, { status: 'ready' })
    this.deps.agents.signedIn(agentId)
  }

  /** Replaces the prepared session once the agent's settings change on disk. */
  private watchPrepared(live: Live): void {
    if (this.stopped) return
    const prepared = live.prepared
    const targets =
      prepared && this.deps.settingsTargets?.(live.record.agentId, workDir(live.record))
    if (!prepared || !targets?.length) return
    prepared.unwatch = watchSettings(
      targets,
      () => {
        if (this.stopped) return
        const slot = this.preparedSlots.get(prepared.portId)
        if (!slot || live.prepared !== prepared || slot.current !== live) return
        slot.stale = true
        this.prepare({ ...prepared.params, replace: true }, prepared.portId).catch(() => {})
      },
      this.timings.settingsDelayMs,
      (message) => this.deps.diagnostics.log('warn', message),
    )
  }

  /** Drops every un-adopted prepared draft session for `agentId`. */
  private async dropPreparedFor(agentId: AgentId): Promise<void> {
    const waits: Promise<void>[] = []
    for (const live of [...this.live.values()]) {
      if (live.record.agentId === agentId && live.prepared && !live.prepared.adopting) {
        waits.push(this.dropPrepared(live).catch(() => {}))
      }
    }
    if (waits.length > 0) await Promise.all(waits)
  }

  /** Takes the prepared session off its window and removes it from its agent, leaving no trace. */
  private async dropPrepared(live: Live, { agentGone = false } = {}): Promise<void> {
    const prepared = live.prepared
    if (!prepared) return
    live.prepared = null
    prepared.unwatch?.()
    const slot = this.preparedSlots.get(prepared.portId)
    if (slot?.current === live) slot.current = null
    if (slot?.next === live) slot.next = null
    if (slot && !slot.current && !slot.next) this.preparedSlots.delete(prepared.portId)
    live.closing = true
    const { agentId, acpSessionId, projectPath } = live.record
    const connected = live.connection !== null && !!acpSessionId
    if (this.live.get(live.id) === live) this.dropLive(live)
    this.forget(live.id, [prepared.portId])
    const runtime = this.deps.agents.runtime(agentId)
    // An agent that exited took the session with it, but for one that stores it the record stays
    // for the next start to remove.
    if (connected && runtime && !agentGone) {
      await this.removeUnlisted(live.id, runtime, acpSessionId)
      this.deps.prepared?.remove(agentId, acpSessionId)
    }
    if (prepared.scratch) await this.deps.scratch.removeIfEmpty(projectPath)
  }

  /** The prepared sessions a host that stopped without removing them left in the agent. */
  private async removeLeftovers(runtime: AgentRuntime): Promise<void> {
    for (const left of this.deps.prepared?.takeLeftovers(runtime.agentId) ?? []) {
      await this.removeUnlisted(`left by an earlier run in ${left.cwd}`, runtime, left.acpSessionId)
      this.deps.prepared?.remove(left.agentId, left.acpSessionId)
    }
  }

  /**
   * Effective config values from a referenced prepared session that could not be adopted (for
   * example because the new session runs in a new worktree or as a role), so one-off choices
   * such as permission mode still carry into the created session.
   */
  private preparedOptionsOf(
    params: {
      agentId: AgentId
      projectPath: string | null
      parentId?: string
      preparedId?: string
    },
    projectPath: string,
    options: Record<string, string | boolean>,
    portId?: string,
  ): Record<string, string | boolean> {
    if (params.preparedId === undefined) return {}
    const asked = this.live.get(params.preparedId)
    if (!asked?.prepared || asked.record.agentId !== params.agentId) return {}
    if (portId !== undefined && asked.prepared.portId !== portId) return {}
    if (asked.record.parentId !== (params.parentId ?? null)) return {}
    if (asked.thread.session.status !== 'ready') return {}
    if (this.preparedSlots.get(asked.prepared.portId)?.stale) return {}
    if (
      params.projectPath === null
        ? !asked.prepared.scratch
        : !samePath(asked.record.projectPath, projectPath, this.deps.platform)
    ) {
      return {}
    }
    const config = asked.thread.session.config
    const model = config.find((o) => o.category === 'model' && o.type === 'select')
    const switchedModel =
      model !== undefined && model.id in options && options[model.id] !== model.value
    const values: Record<string, string | boolean> = {}
    for (const option of config) {
      if (switchedModel && option.category === 'thought_level') continue
      values[option.id] = option.value
    }
    return values
  }

  /**
   * Resolves the prepared session to adopt for `sessions.create`: the explicit `preparedId` when
   * supplied, or the window's matching in-flight/ready prepared session for the same agent, folder
   * and parent when the first send races ahead of `sessions.prepare`'s response.
   */
  private preparedCandidateForCreate(
    params: {
      agentId: AgentId
      projectPath: string | null
      parentId?: string
      preparedId?: string
      worktree?: { base: string; branch?: string; repositories?: string[] }
      startedBy?: string
      from?: FromSession
      scope?: PermissionScope
      bot?: BotSessionRef
    },
    portId?: string,
  ): { preparedId: string; explicit: boolean } | null {
    if (params.worktree !== undefined) return null
    if (params.preparedId !== undefined) {
      return { preparedId: params.preparedId, explicit: true }
    }
    if (
      portId === undefined ||
      params.bot !== undefined ||
      params.scope !== undefined ||
      params.startedBy !== undefined ||
      params.from !== undefined
    ) {
      return null
    }
    const slot = this.preparedSlots.get(portId)
    if (!slot) return null
    const key = preparedKey({
      agentId: params.agentId,
      projectPath: params.projectPath,
      ...(params.parentId !== undefined ? { parentId: params.parentId } : {}),
    })
    const candidate = slot.next ?? (slot.stale ? null : slot.current)
    if (!candidate?.prepared || candidate.prepared.adopting || candidate.prepared.key !== key) {
      return null
    }
    return { preparedId: candidate.id, explicit: false }
  }

  /**
   * The first send's session: the window's prepared one, with the values it was set to, or the
   * one opening in its place when the agent's settings changed. Null when none is ready to use,
   * so the caller creates the session afresh.
   */
  /** `prompt` is already hydrated. */
  private async adopt(params: {
    agentId: AgentId
    preparedId: string
    parentId?: string
    prompt: UserContent[] | undefined
    device?: FromDevice
    language?: string
    options?: Record<string, string | boolean>
  }): Promise<SessionSummary | null> {
    const asked = this.live.get(params.preparedId)
    if (!asked?.prepared || asked.record.agentId !== params.agentId) return null
    if (asked.record.parentId !== (params.parentId ?? null)) return null
    const { portId, key } = asked.prepared
    const slot = this.preparedSlots.get(portId)
    const live = slot?.stale && slot.next?.prepared?.key === key ? slot.next : asked
    if (!live.prepared || live.prepared.adopting) return null
    let finishAdopting!: () => void
    const adopting = new Promise<void>((resolve) => {
      finishAdopting = resolve
    })
    const preparedRef = live.prepared
    preparedRef.adopting = adopting
    let settled = false
    const releaseAdopting = () => {
      if (settled) return
      settled = true
      if (preparedRef.adopting === adopting) preparedRef.adopting = null
      finishAdopting()
    }
    try {
      try {
        await preparedRef.opening
      } catch {
        return null
      }
      await this.configQueues.get(live.id)
      if (!live.prepared || this.live.get(live.id) !== live || !live.connection) return null
      if (live.thread.session.status !== 'ready') return null
      const requestedOptions = params.options ?? {}
      if (
        Object.keys(requestedOptions).length > 0 &&
        this.startsInFullAccess(live, requestedOptions) !== live.prepared.fullAccess
      ) {
        return null
      }
      if (live.record.parentId !== null) {
        const parent =
          this.live.get(live.record.parentId)?.record ?? this.records.get(live.record.parentId)
        if (!parent) return null
        const expected = parent.worktree?.path ?? null
        const actual = live.record.worktree?.path ?? null
        if (
          (expected === null) !== (actual === null) ||
          (expected !== null && actual !== null && !samePath(expected, actual, this.deps.platform))
        ) {
          return null
        }
        if (live.record.worktree?.removed !== undefined) return null
      }
      const prepared = live.prepared
      live.prepared = null
      prepared.unwatch?.()
      if (slot) {
        for (const other of [slot.current, slot.next]) {
          if (other && other !== live) void this.dropPrepared(other)
        }
        this.preparedSlots.delete(portId)
      }
      this.deps.prepared?.remove(live.record.agentId, live.record.acpSessionId)
      releaseAdopting()
    } finally {
      releaseAdopting()
    }
    const requestedOptions = params.options ?? {}
    const ownConfig = live.thread.session.config
    const changedOptions: Record<string, string | boolean> = {}
    for (const [id, value] of Object.entries(requestedOptions)) {
      const resolved = resolveStartOption(ownConfig, id, value)
      if (!resolved || resolved.option.value !== resolved.value) {
        changedOptions[id] = value
      }
    }
    const cachedConfig =
      Object.keys(changedOptions).length > 0
        ? (this.deps.options?.get(live.record.agentId)?.config ?? [])
        : []
    if (Object.keys(changedOptions).length > 0) {
      await this.applyStartOptions(live, live.connection, changedOptions, {
        stop: () => live.closing || !live.connection || live.connection.isClosed,
      })
      if (live.closing || this.live.get(live.id) !== live) throw removedWhileStarting()
    }
    const { projectPath } = live.record
    if (!this.deps.scratch.contains(projectPath)) await this.deps.projects.add(projectPath)
    const projectOwner =
      live.record.parentId !== null && this.has(live.record.parentId)
        ? (this.recordOf(live.record.parentId).projectOwner ?? this.projectOwnerOf(projectPath))
        : this.projectOwnerOf(projectPath)
    if (projectOwner) live.record.projectOwner = projectOwner
    else delete live.record.projectOwner
    const now = this.now()
    Object.assign(live.record, { createdAt: now, updatedAt: now, lastViewedAt: now })
    live.used = true
    live.hiddenSince = this.inFront(live.id) ? null : now
    const { prompt } = params
    if (params.language !== undefined) live.titleLanguage = params.language
    const entryId = prompt
      ? this.addPrompt(
          live,
          prompt,
          now,
          undefined,
          params.device,
          undefined,
          undefined,
          params.language,
        )
      : null
    if (live.connection?.isClosed) {
      this.update(live, { status: 'closed' })
    }
    this.save(live)
    this.touch(live.id)
    if (prompt && entryId) {
      if (this.waitsForWorktree(live)) {
        live.heldFirst = {
          content: prompt,
          entryId,
          ...(params.device ? { device: params.device } : {}),
          portId,
        }
      } else if (Object.keys(changedOptions).length > 0 && !live.connection?.isClosed) {
        const finalConfig = live.thread.session.config
        const wanted = Object.entries(changedOptions).flatMap(([id, value]): ConfigOption[] => {
          const resolved = resolveStartOption(finalConfig, id, value)
          if (resolved) return [{ ...resolved.option, value: resolved.value }]
          const fallback =
            ownConfig.find(
              (o) => o.id === id && o.category !== 'thought_level' && o.category !== 'model_config',
            ) ??
            cachedConfig.find(
              (o) => o.id === id && o.category !== 'thought_level' && o.category !== 'model_config',
            )
          return fallback ? [{ ...fallback, value }] : []
        })
        const notice = lostValuesNotice(lostValues(wanted, finalConfig), {
          subject: 'start',
          held: true,
        })
        if (!notice) {
          this.startTurn(live, prompt, now, entryId, portId)
        } else {
          this.emit(live, [
            {
              op: 'entry.add',
              entry: {
                kind: 'notice',
                id: this.nextId(live),
                ...notice,
                after: agentEntryBefore(live.thread),
              },
            },
          ])
          this.update(live, {
            queue: [
              {
                id: randomUUID(),
                content: prompt,
                at: now,
                ...(params.device ? { device: params.device } : {}),
              },
              ...live.thread.session.queue,
            ],
            queuePaused: true,
          })
          this.persist(live)
        }
      } else {
        this.startTurn(live, prompt, now, entryId, portId)
      }
    }
    return this.summary(live.id)
  }

  /**
   * `session/new`, then the start values that differ from the new session's own; on
   * `auth_required` the session waits in that state and stays live. It enters the index once
   * `session/new` answers, so one closed while its values are set stays listed, closed. One
   * deleted, or whose project is removed, before or while it starts is not saved again, and the
   * start fails with `not_found`.
   */
  private startNew(live: Live): Promise<void> {
    return this.deps.agents.whileOpening(live.record.agentId, this.openNew(live))
  }

  private async openNew(live: Live): Promise<void> {
    const gone = (): boolean => live.closing || this.live.get(live.id) !== live
    let runtime: AgentRuntime
    try {
      runtime = await this.deps.agents.ensureReady(live.record.agentId)
    } catch (error) {
      // Its failure, such as the agent's exit, no longer belongs to a session that went meanwhile.
      if (gone()) throw removedWhileStarting()
      throw this.failStart(live, error, { action: 'create' })
    }
    if (gone()) throw removedWhileStarting()
    let setup
    let attach: SessionOptions
    try {
      attach = await this.attachOptions(live.id, live.record, runtime)
      if (this.startsInFullAccess(live, live.startValues)) attach = { ...attach, fullAccess: true }
      setup = await runtime.connection.newSession(await this.cwdOf(live), attach)
    } catch (error) {
      // Its failure, such as the agent's exit, no longer belongs to a session that went meanwhile.
      if (gone()) throw removedWhileStarting()
      const failed = this.failStart(live, error, { action: 'create' })
      // The first message waits for the sign-in, which retries the start and then sends it.
      if (failed.code === 'auth_required' && live.first) this.signInNotice(live, failed)
      throw failed
    }
    if (live.startedMode) this.holdStartedMode(live, setup.config)
    if (gone()) {
      // It never reached the index, so the agent's new session goes the way a hidden one does.
      await this.removeUnlisted(live.id, runtime, setup.sessionId)
      throw removedWhileStarting()
    }
    if (this.stopped) {
      // The quit ran while `session/new` was pending: the message waits in its queue and the
      // session goes into the index and the thread store as the quit closes them.
      live.record.acpSessionId = setup.sessionId
      this.noteSystemPrompt(live.record, attach, setup.sessionId)
      this.update(live, {
        acpSessionId: setup.sessionId,
        config: chosenConfig(setup.config, live.startValues),
        status: 'closed',
      })
      this.save(live)
      this.holdFirst(live)
      this.checkpoint(live, { afterShutdown: true })
      return
    }
    live.record.acpSessionId = setup.sessionId
    this.noteSystemPrompt(live.record, attach, setup.sessionId)
    this.stampConfig(live.record)
    this.attach(live, runtime.connection)
    this.attachedOn(live, setup.harnessVersion, false)
    live.failure = null
    const { agentId } = live.record
    // The cache names options the agent may fail to report on start, so read it before `started`.
    const cached = this.deps.options?.get(agentId)?.config ?? []
    const own = setup.config
    const replaced =
      this.deps.options?.started(
        agentId,
        own,
        pathKey(live.record.projectPath, this.deps.platform),
      ) ?? []
    if (own.length > 0)
      void this.deps.agents.noteOptionsObserved?.(agentId, live.record.projectPath)
    // A remembered value that a later change outside Kettu replaced is not set again.
    // Workflow step sessions carry explicit/inherited task picks rather than remembered defaults,
    // and Bot sessions preserve explicitly configured model/effort overrides against folder changes.
    if (live.record.origin !== 'task') {
      const isBotSession = live.record.origin === 'bot_main' || live.record.origin === 'bot_work'
      for (const { option, wanted } of replaced) {
        if (isBotSession && live.explicitStartCategories?.has(option.category)) continue
        if (live.startValues[option.id] === wanted) delete live.startValues[option.id]
      }
    }
    // Re-clamp auto-inherited child permission modes against the live `session/new` choices so a
    // target session with a narrower menu degrades safely without holding the first message.
    if (live.inheritedModeKeys && live.record.parentId !== null) {
      const exact = await this.inheritedParentModeOf(live.record.parentId, agentId, own)
      for (const id of live.inheritedModeKeys) {
        if (id in exact) live.startValues[id] = exact[id]!
        else delete live.startValues[id]
      }
    }
    // Apply unranked same-harness workflow step permission modes against live `session/new` choices.
    if (live.taskPermission && !live.startedMode && harnessOf(agentId) !== 'pi') {
      const resolved = resolveWorkflowStepPermission({
        policy: live.taskPermission,
        targetAgentId: agentId,
        targetConfig: own,
        allowFullAccess: this.allowsAgentFullAccess(agentId),
      })
      if (resolved.mode !== null) {
        live.startValues[resolved.mode.optionId] = resolved.mode.value
      }
    }
    // Drop stale remembered permission modes that the agent no longer offers so new sessions fall
    // back to the agent's default mode cleanly without holding the first message.
    if (live.rememberedModeKeys) {
      for (const id of live.rememberedModeKeys) {
        const value = live.startValues[id]
        const option = own.find((o) => o.id === id)
        if (value === undefined || !option || !isValueOf(option, value)) {
          delete live.startValues[id]
        }
      }
    }
    this.update(live, {
      acpSessionId: setup.sessionId,
      config: setup.config,
      error: null,
    })
    this.save(live)
    const config = await this.applyStartOptions(live, runtime.connection, live.startValues, {
      remember:
        live.record.startedBy === undefined &&
        live.record.origin !== 'task' &&
        live.record.origin !== 'bot_work' &&
        live.routineScope === null &&
        live.routineMode === null,
      skipRemember: live.skipRememberKeys,
      stop: () => gone() || runtime.connection.isClosed,
    })
    if (gone()) {
      // Closing or deleting it already closed or deleted the agent's session; closing it kept the
      // first message in its paused queue.
      if (live.removing || !this.has(live.id)) throw removedWhileStarting()
      return
    }
    if (runtime.connection.isClosed) {
      // The agent went while the values were set, which leaves the session stored and closed. Its
      // values were not refused, only not set, so there is nothing to say.
      this.update(live, {
        config: chosenConfig(config, live.startValues),
        status: 'closed',
      })
      this.persist(live)
      this.touch(live.id)
      const first = live.first
      live.first = null
      if (first) this.startTurn(live, first.content, this.now(), first.entryId, first.portId)
      return
    }
    // Scoped sessions (routines and Bot work sessions) start in their asking mode before anything is sent.
    if (live.routineMode !== null) await this.applyRoutineMode(live, runtime.connection)
    if (live.startedMode) await this.applyStartedMode(live, runtime.connection)
    if (gone()) {
      if (live.removing || !this.has(live.id)) throw removedWhileStarting()
      return
    }
    const finalConfig = live.thread.session.config
    // Clear the startup-only mode hold once a user session's (or policy-resolved task step's)
    // initial mode is settled so later resumes preserve the effective mode directly.
    if (
      live.record.origin === 'user' ||
      (live.record.origin === 'task' && live.startedMode?.scope === 'same-scope')
    ) {
      live.startedMode = null
    }
    this.update(live, { status: 'ready' })
    this.save(live)
    this.deps.agents.signedIn(agentId)
    this.touch(live.id)
    const first = live.first
    live.first = null
    if (!first) return
    if (this.waitsForWorktree(live)) {
      live.heldFirst = first
      return
    }
    // The first message never goes out with a value the user did not choose. Per-model capability
    // options (`thought_level` and `model_config`, such as Codex speed tiers) that the target
    // model/session does not expose at all are not treated as fatal missing options.
    const wanted = Object.entries(live.startValues).flatMap(([id, value]): ConfigOption[] => {
      const resolved = resolveStartOption(finalConfig, id, value)
      if (resolved) return [{ ...resolved.option, value: resolved.value }]
      const fallback =
        own.find(
          (o) => o.id === id && o.category !== 'thought_level' && o.category !== 'model_config',
        ) ??
        cached.find(
          (o) => o.id === id && o.category !== 'thought_level' && o.category !== 'model_config',
        )
      return fallback ? [{ ...fallback, value }] : []
    })
    const notice = lostValuesNotice(lostValues(wanted, finalConfig), {
      subject: 'start',
      held: true,
    })
    if (!notice) {
      this.startTurn(live, first.content, this.now(), first.entryId, first.portId)
      return
    }
    this.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.nextId(live),
          ...notice,
          after: agentEntryBefore(live.thread),
        },
      },
    ])
    this.update(live, {
      queue: [
        {
          id: randomUUID(),
          content: first.content,
          at: this.now(),
          ...(first.from ? { from: first.from } : {}),
          ...(first.device ? { device: first.device } : {}),
          ...(first.kettu ? { kettu: first.kettu } : {}),
        },
        ...live.thread.session.queue,
      ],
      queuePaused: true,
    })
    this.persist(live)
  }

  /**
   * A new session closed, or stopped by the quit, before its first message went out: the message
   * waits at the front of its paused queue, and the thread says so, as it does for a prompt held
   * when the mode was lost.
   */
  private holdFirst(live: Live): void {
    if (!live.saved || !live.first) return
    const { content, from, kettu } = live.first
    live.first = null
    this.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.nextId(live),
          severity: 'info',
          title: t('notice.closedBeforeSent.title'),
          description: t('notice.closedBeforeSent.description'),
          after: agentEntryBefore(live.thread),
        },
      },
    ])
    const queue = live.thread.session.queue
    this.update(live, {
      queue: [
        {
          id: randomUUID(),
          content,
          at: this.now(),
          ...(from ? { from } : {}),
          ...(kettu ? { kettu } : {}),
        },
        ...queue,
      ],
      queuePaused: true,
    })
    this.persist(live)
  }

  /** The thread's notice that the agent asks to sign in, as a failed turn adds it. */
  private signInNotice(live: Live, error: HostError): void {
    const id = this.nextId(live)
    live.signInNotices.push(id)
    this.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id,
          severity: 'error',
          title: t('notice.signInNeeded', { agent: this.deps.agents.name(live.record.agentId) }),
          description: error.message,
          after: agentEntryBefore(live.thread),
        },
      },
    ])
  }

  /** Removes an agent's session that no thread or index entry holds, leaving no trace. */
  private async removeUnlisted(
    sessionId: string,
    runtime: AgentRuntime,
    acpSessionId: string,
  ): Promise<void> {
    const log = (message: string): void =>
      this.deps.diagnostics.log('warn', `Could not remove the session of ${sessionId}: ${message}`)
    if (runtime.connection.hiddenSessions) {
      await runtime.connection.removeHidden(acpSessionId, log)
    } else if (runtime.init.capabilities.closeSession) {
      runtime.connection.unregister(acpSessionId)
      await runtime.connection.closeSession(acpSessionId).catch((error: unknown) => {
        log((error as Error).message)
      })
    }
  }

  /**
   * Sets the values New session chose, in `startOrder`, each against the options as they stand
   * after the one before. A level the model then set lacks goes to the nearest lower one it
   * offers, which is not remembered as the user's. A value the session does not offer, or one the
   * agent refuses, is logged and left at the agent's value, so the start itself never fails on it.
   * With `restore` the values are ones a session already had, a fork's source's or its own as it
   * attaches again: they are not the user's latest choice, and the model is sent again while an
   * option is missing, since an agent can list an option only once a model is set. With `from`,
   * the options are worked on apart from the session's and returned, for the caller to report once
   * all are set; `stop` ends it before the next value.
   */
  private async applyStartOptions(
    live: Live,
    connection: AgentConnection,
    options: Record<string, string | boolean>,
    {
      restore = false,
      remember = true,
      skipRemember,
      from,
      stop,
      resend,
    }: {
      restore?: boolean
      /** Whether the values count as the user's choice; not those an agent picked for a session. */
      remember?: boolean
      /** Specific option ids populated from defaults/inheritance that must not overwrite remembered values. */
      skipRemember?: ReadonlySet<string>
      from?: ConfigOption[]
      stop?: () => boolean
      /** Options sent even when they look unchanged, since the agent may not have kept them. */
      resend?: ReadonlySet<string>
    } = {},
  ): Promise<ConfigOption[]> {
    const { agentId } = live.record
    const canRemember = (id: string): boolean => !restore && remember && !skipRemember?.has(id)
    let held = from
    const current = (): ConfigOption[] => held ?? live.thread.session.config
    for (const id of startOrder(current(), Object.keys(options))) {
      if (stop?.()) break
      const config = current()
      const asked = options[id]
      const resolved = asked !== undefined ? resolveStartOption(config, id, asked) : null
      const option = resolved?.option
      const targetId = option?.id ?? id
      const value = resolved ? resolved.value : asked
      const mapped = resolved?.mapped ?? false
      const offerMissing =
        restore &&
        option?.category === 'model' &&
        Object.keys(options).some((wanted) => !config.some((o) => o.id === wanted))
      if (
        value === undefined ||
        (option?.value === value && !offerMissing && !resend?.has(targetId))
      ) {
        // An explicit choice that matches the agent's own default (e.g. switching permission mode
        // back from Full access to default) still needs to update the remembered value.
        if (
          value !== undefined &&
          option &&
          canRemember(id) &&
          !mapped &&
          value === asked &&
          this.deps.options?.rememberedOf(agentId)[option.id] !== value
        ) {
          this.deps.options?.chose(agentId, option, value, config)
        }
        continue
      }
      if (!option || !isValueOf(option, value)) {
        this.deps.diagnostics.log(
          'warn',
          `${agentId} session ${live.id} does not offer ${id} = ${String(value)}; keeping the agent's value`,
        )
        continue
      }
      try {
        let next: ConfigOption[]
        if (targetId === SYNTHETIC_MODE_ID) {
          await connection.setMode(live.record.acpSessionId, value as string)
          next = config.map((o): ConfigOption => (o.id === targetId ? { ...o, value } : o))
        } else if (this.shouldRecreatePreparedAgyMode(live, connection, option, value)) {
          next = mergeConfig(
            config,
            await this.recreatePreparedAgyMode(live, connection, option, value),
          )
        } else {
          next = mergeConfig(
            config,
            await connection.setConfigOption(live.record.acpSessionId, targetId, value),
          )
        }
        // Gone meanwhile: what the agent answered no longer belongs to a session.
        if (stop?.()) break
        if (held) held = next
        else this.update(live, { config: next })
        if (canRemember(id) && !mapped && value === asked) {
          this.deps.options?.chose(agentId, option, value, next)
        } else if (!restore) this.deps.options?.seen(agentId, next)
      } catch (error) {
        this.deps.diagnostics.log(
          'warn',
          `${agentId} session ${live.id} refused ${targetId} = ${String(value)}: ${agentError(error).message}`,
        )
      }
    }
    return current()
  }

  /**
   * A run's session starts in the mode its level names; one that cannot be set fails the run
   * before anything is sent, so it never starts in a broader mode than its scope.
   */
  private async applyRoutineMode(live: Live, connection: AgentConnection): Promise<void> {
    const wanted = live.routineMode
    if (wanted === null) return
    const option = live.thread.session.config.find(
      (candidate) => candidate.category === 'mode' && candidate.type === 'select',
    )
    // An agent that offers no modes has no broader one to choose, and its own rules ask.
    if (!option) return
    const choice = option.choices?.find((candidate) => candidate.value === wanted)
    if (!choice) {
      throw new HostError(
        'restricted',
        t('routines.noScopeMode', { agent: this.deps.agents.name(live.record.agentId) }),
      )
    }
    if (option.value === wanted) return
    try {
      await this.setModeBeforeStart(live, connection, option, wanted)
      if (option.id in live.startValues) live.startValues[option.id] = wanted
    } catch {
      throw new HostError(
        'restricted',
        t('routines.modeFailed', { agent: this.deps.agents.name(live.record.agentId) }),
      )
    }
  }

  /** Sets a starting session's mode option before its first prompt; the agent's refusal throws. */
  private async setModeBeforeStart(
    live: Live,
    connection: AgentConnection,
    option: ConfigOption,
    value: string,
  ): Promise<void> {
    let config: ConfigOption[]
    if (option.id === SYNTHETIC_MODE_ID) {
      await connection.setMode(live.record.acpSessionId, value)
      config = live.thread.session.config.map((current) =>
        current.id === option.id ? { ...current, value } : current,
      )
    } else {
      config = mergeConfig(
        live.thread.session.config,
        await connection.setConfigOption(live.record.acpSessionId, option.id, value),
      )
    }
    this.update(live, { config })
    this.save(live)
  }

  /**
   * Starts a Bot work session at its level: full access in the agent's full access mode; below
   * that, Claude Code and Codex in an asking mode with Kettu answering inside the level, and
   * other agents in their own asking mode so every change asks the user.
   */
  private configureBotLevel(
    live: Live,
    agentId: AgentId,
    level: BotGrantLevel,
    requestedMode: string | null,
  ): void {
    if (level === 'full') {
      this.configureScopedOrTieredPermission(live, {
        agentId,
        scope: scopeOfLevel('commands'),
        permissionMode: 'full-access',
        requestedMode,
      })
      return
    }
    if (BOT_GATED_HARNESSES.has(harnessOf(agentId))) {
      this.configureScopedOrTieredPermission(live, {
        agentId,
        scope: scopeOfLevel(level),
        permissionMode: null,
        requestedMode,
      })
      return
    }
    // No scope gate: the agent's own asking mode puts every change to the user.
    live.routineScope = null
    live.routineMode = askingModeForScope(agentId, scopeLevelOf(level))
  }

  /**
   * Configures either a legacy scope-gated asking mode or an explicit 4-tier permission policy
   * (used by routines and owner-initiated Bot work sessions). External/non-main callers must pass
   * `permissionMode: null` so they stay locked inside `scope`.
   */
  private configureScopedOrTieredPermission(
    live: Live,
    params: {
      agentId: AgentId
      scope: PermissionScope
      permissionMode: WorkflowPermissionMode | null
      requestedMode: string | null
    },
  ): void {
    const { agentId, scope, permissionMode, requestedMode } = params
    const harness = harnessOf(agentId)
    if (permissionMode === null) {
      live.routineScope = scope
      let asking = askingModeForScope(agentId, scope.level)
      // Allow an explicit narrower mode (e.g. read-only) requested inside a scope-gated dispatch.
      if (asking !== null && requestedMode !== null && isRanked(harness)) {
        const normalized = normalizeModeAlias(harness, requestedMode)
        const askingRank = modeRank(harness, asking) ?? 1
        const wantedRank = modeRank(harness, normalized)
        if (wantedRank !== null && wantedRank <= askingRank) {
          asking = startedMode(harness, normalized, askingRank, { allowFullAccess: false })
        }
      }
      live.routineMode = asking
      return
    }
    const policy: TaskPermissionPolicy = { source: 'explicit', level: permissionMode }
    live.record.permissionPolicy = policy
    const allowFullAccess = this.allowsAgentFullAccess(agentId)
    const resolved = resolveWorkflowStepPermission({
      policy,
      targetAgentId: agentId,
      allowFullAccess,
    })
    if (isRanked(harness)) {
      if (resolved.mode !== null) {
        const ceilingRank = modeRank(harness, resolved.mode.value) ?? 1
        let wanted = resolved.mode.value
        if (requestedMode !== null) {
          const normalized = normalizeModeAlias(harness, requestedMode)
          if (startableModes(harness, FULL_ACCESS_RANK).includes(normalized)) {
            wanted = startedMode(harness, normalized, ceilingRank, { allowFullAccess })
          }
        }
        live.startedMode = {
          starter: ceilingRank,
          wanted,
          scope: 'same-scope',
          ceiling: ceilingRank,
        }
        live.routineScope = null
        live.routineMode = null
      } else {
        live.routineScope = scope
        live.routineMode = askingModeForScope(agentId, scope.level)
      }
      return
    }
    if (harness === 'pi') {
      live.startedMode = null
      live.routineMode = null
      if (permissionMode === 'full-access' && allowFullAccess) {
        live.routineScope = null
        live.sessionAlwaysAllow = true
        live.record.sessionAlwaysAllow = true
      } else if (permissionMode === 'ask') {
        live.routineScope = null
      } else if (permissionMode === 'accept-edits') {
        live.routineScope = { level: 'edit', web: scope.web }
      } else {
        live.routineScope = { level: 'commands', web: scope.web }
      }
      return
    }
    // Other unranked harnesses (e.g. OpenCode, Cline): lift the asking lock when explicit tier is set.
    live.startedMode = null
    live.routineScope = null
    live.routineMode = null
  }

  /**
   * Resolves the effective inheritance scope and ceiling rank for a verified caller session:
   * - Top-level user sessions inherit up to their current effective rank (or Full access when unranked and not planning).
   * - Workflow step sessions (`task`), routines with `allowSubsessions` + explicit `permissionMode`,
   *   and owner-initiated `bot_work` sessions with an explicit `permissionPolicy` inherit up to
   *   their policy ceiling (never exceeding their live effective mode).
   * - Everything else (plugins, external Bot threads, scope-gated routines) stays `cross-scope`.
   */
  private resolveStarterGrant(starterRecord: SessionRecord | undefined): {
    scope: StartedScope
    starter: ModeRank | null
    inheritsFromPolicy: boolean
  } {
    if (!starterRecord || this.live.get(starterRecord.id)?.prepared) {
      return { scope: 'cross-scope', starter: null, inheritsFromPolicy: false }
    }
    const isTopUser =
      starterRecord.origin === 'user' &&
      starterRecord.startedBy === undefined &&
      starterRecord.remoteStartedBy === undefined
    if (isTopUser) {
      return {
        scope: 'same-scope',
        starter: this.starterRank(starterRecord.id),
        inheritsFromPolicy: false,
      }
    }
    const live = this.live.get(starterRecord.id)
    const policy = live?.taskPermission ?? starterRecord.permissionPolicy ?? null
    const canInheritPolicy =
      policy !== null &&
      policy.level !== null &&
      (starterRecord.origin === 'task' ||
        (starterRecord.origin === 'routine' && starterRecord.routineAllowSubsessions === true) ||
        (starterRecord.origin === 'bot_work' && starterRecord.bot?.sourceKind === 'main'))
    if (canInheritPolicy && policy?.level) {
      const policyRank = workflowPermissionRank(policy.level)
      const liveRank = this.starterRank(starterRecord.id)
      const effectiveRank =
        liveRank !== null ? (Math.min(policyRank, liveRank) as ModeRank) : policyRank
      return {
        scope: 'same-scope',
        starter: effectiveRank,
        inheritsFromPolicy: true,
      }
    }
    return { scope: 'cross-scope', starter: null, inheritsFromPolicy: false }
  }

  /**
   * Resolves the server-authoritative permission hold for an agent-, plugin-, or workflow-started
   * session from the real parent session record, host identity, and canonical target project path.
   * Never trusts caller-supplied parent rank or scope claims.
   */
  private resolveStartedHold(
    params: {
      agentId: AgentId
      parentId?: string
      startedBy?: string
      startedMode: { starter: ModeRank | null; wanted: string | null }
      parentHostId?: string
      targetHostId?: string
    },
    targetProjectPath: string,
  ): StartedModeHold {
    const starterId = params.startedBy
    const starterRecord =
      starterId !== undefined && !isPluginStarter(starterId)
        ? (this.live.get(starterId)?.record ?? this.records.get(starterId))
        : undefined
    const parentHostId = params.parentHostId ?? (starterRecord ? this.hostId : null)
    const targetHostId = params.targetHostId ?? this.hostId
    const parentMatches =
      starterRecord !== undefined &&
      (params.parentId === undefined || params.parentId === starterRecord.id)
    const grant = parentMatches
      ? this.resolveStarterGrant(starterRecord)
      : { scope: 'cross-scope' as StartedScope, starter: null, inheritsFromPolicy: false }
    const scope: StartedScope =
      grant.scope === 'same-scope'
        ? 'same-scope'
        : resolveStartedScope(
            {
              verifiedParent: false,
              parentHostId,
              targetHostId,
              parentProject: null,
              targetProject: targetProjectPath,
            },
            (a, b) => samePath(a, b, this.deps.platform),
          )
    const starter =
      grant.scope === 'same-scope'
        ? grant.starter
        : params.startedMode.starter !== null
          ? (Math.min(params.startedMode.starter, STARTED_MAX) as ModeRank)
          : null
    return {
      starter,
      wanted: params.startedMode.wanted,
      scope,
      ceiling: null,
    }
  }

  /**
   * Sets the start value of a started session's mode once the agent's own is known:
   * - In `same-scope` with a ranked parent, inherits the parent's current effective permission
   *   tier directly (including Full access) unless a narrower mode was explicitly asked.
   * - In `same-scope` with an unranked top-level owner parent (`starter === null`), respects the
   *   explicitly requested mode or falls back to the target agent's configured/remembered mode
   *   without imposing an artificial Auto cap.
   * - In `cross-scope`, uses the agent's start/default mode capped below Full access.
   */
  private holdStartedMode(live: Live, config: readonly ConfigOption[]): void {
    const hold = live.startedMode
    const { agentId } = live.record
    const harness = harnessOf(agentId)
    const optionId = modeOptionId(agentId)
    if (!hold || optionId === null || !isRanked(harness)) return
    const own = config.find((option) => option.id === optionId)?.value
    const rememberedRaw = this.deps.options?.rememberedOf(agentId)?.[optionId]
    const configuredOrDefault =
      startModeIn(this.deps.settings(), agentId) ??
      (typeof own === 'string' ? own : defaultMode(harness))
    const agentMode =
      hold.scope === 'same-scope' && hold.starter === null
        ? (startModeIn(this.deps.settings(), agentId) ??
          (typeof rememberedRaw === 'string' ? rememberedRaw : null) ??
          (typeof own === 'string' ? own : defaultMode(harness)))
        : configuredOrDefault
    const allowFullAccess = this.allowsAgentFullAccess(agentId)
    hold.ceiling = startedCeiling(hold.starter, harness, agentMode, hold.scope)
    const inherits = hold.scope === 'same-scope' && hold.starter !== null
    const fallback = inherits
      ? inheritedMode(harness, hold.ceiling, { allowFullAccess })
      : agentMode
    live.startValues[optionId] = startedMode(harness, hold.wanted ?? fallback, hold.ceiling, {
      allowFullAccess,
    })
  }

  /**
   * A started session keeps a mode under its ceiling and no wider than the mode held for it,
   * falling back to the widest allowed mode the agent takes when the one held is refused; one it
   * leaves wider fails the start before anything is sent.
   */
  private async applyStartedMode(live: Live, connection: AgentConnection): Promise<void> {
    const ceiling = live.startedMode?.ceiling ?? null
    const { agentId } = live.record
    const harness = harnessOf(agentId)
    const optionId = modeOptionId(agentId)
    if (ceiling === null || optionId === null || !isRanked(harness)) return
    const option = live.thread.session.config.find(
      (candidate) => candidate.id === optionId && candidate.type === 'select',
    )
    const held = live.startValues[optionId]
    const limit = Math.min(
      ceiling,
      typeof held === 'string' ? (modeRank(harness, held) ?? 1) : ceiling,
    ) as ModeRank
    const allowed = startableModes(harness, limit, {
      allowFullAccess: this.allowsAgentFullAccess(agentId),
    })
    const currentValue = (): string | null => {
      const latest = live.thread.session.config.find(
        (candidate) => candidate.id === optionId && candidate.type === 'select',
      )?.value
      return typeof latest === 'string' ? latest : null
    }
    const offered = option?.choices?.map((choice) => choice.value) ?? []
    if (option && typeof option.value === 'string' && allowed.includes(option.value)) {
      if (option.value === held) return
      // `held` was refused or not offered during `applyStartOptions` while the session stayed at a
      // narrower allowed mode; try any wider allowed mode up to `limit`, then keep `startValues`
      // synced with the mode that actually took effect so `lostValues` does not hold the prompt.
      const currentRank = modeRank(harness, option.value) ?? 1
      for (const mode of [...allowed].reverse()) {
        if (mode === held || mode === option.value) continue
        if ((modeRank(harness, mode) ?? 1) <= currentRank) break
        if (!offered.includes(mode)) continue
        try {
          await this.setModeBeforeStart(live, connection, option, mode)
          const actual = currentValue()
          if (
            actual !== null &&
            allowed.includes(actual) &&
            (modeRank(harness, actual) ?? 1) > currentRank
          ) {
            live.startValues[optionId] = actual
            return
          }
        } catch {
          // The next narrower mode may still be taken.
        }
      }
      const settled = currentValue()
      if (settled !== null && allowed.includes(settled)) {
        live.startValues[optionId] = settled
        return
      }
    }
    for (const mode of [...allowed].reverse()) {
      if (!option || !offered.includes(mode)) continue
      try {
        await this.setModeBeforeStart(live, connection, option, mode)
        const actual = currentValue()
        if (actual !== null && allowed.includes(actual)) {
          live.startValues[optionId] = actual
          return
        }
      } catch {
        // The next narrower mode may still be taken.
      }
    }
    throw new HostError(
      'restricted',
      t('session.startedModeFailed', { agent: this.deps.agents.name(agentId) }),
    )
  }

  /** Records why a start failed; auth goes to `auth_required`, the rest to `failed`. */
  private failStart(live: Live, error: unknown, failure: Failure): HostError {
    const mapped = agentError(error)
    live.failure = failure
    if (mapped.code === 'auth_required') {
      this.deps.agents.authRequired(live.record.agentId)
      this.update(live, { status: 'auth_required', error: null })
    } else {
      this.update(live, { status: 'failed', error: { message: mapped.message } })
      // A session still being created is in front of the user, and create rejects instead.
      if (live.saved)
        this.deps.events.attention(live.id, 'error', this.titleOf(live), mapped.message)
    }
    this.touch(live.id)
    return mapped
  }

  /**
   * Opens a session: a live one from memory, another from its stored thread without starting its
   * agent, which attaches once the session is used. One with no stored thread, as an imported
   * session, loads its history from the agent and stays live. Agent-side failures leave the
   * session live in `failed` or `auth_required`, so the snapshot shows them with Retry.
   */
  async open(sessionId: string, images: ImageMode = 'refs'): Promise<SessionSnapshot> {
    const existing = this.live.get(sessionId)
    if (existing) {
      if (existing.opening) await existing.opening
      return this.snapshot(sessionId, undefined, images)
    }
    const record = this.recordOf(sessionId)
    const page = await this.readPage(record, (store) => store.page(sessionId, null, null, images))
    if (this.live.has(sessionId) || !this.has(sessionId)) return this.open(sessionId, images)
    if (page) {
      if (!isEmptyStoredThread(record, page.entries.length, page.from, page.older)) {
        // A program outside Kettu holds the session or wrote to it: it comes back through its revive.
        if ((await this.outsideState(record)) === 'current')
          return this.storedSnapshot(record, await this.hydratePage(sessionId, page))
        await this.revive(sessionId)
        return this.snapshot(sessionId, undefined, images)
      }
    }
    // A removed agent cannot replay a session; show what is stored without entering a retryable
    // failed state.
    if (!this.deps.agents.has(record.agentId)) {
      return this.storedSnapshot(record, await this.hydratePage(sessionId, page))
    }
    if (record.origin === 'subagent' && record.parentId) {
      // agy 历史子代理在本地无缓存时，使用一次性独立临时进程单条回放并落盘，避免污染父 agy 进程。
      if (harnessOf(record.agentId) === 'antigravity' && record.acpSessionId !== '') {
        const standalone = await this.loadAgySubagentStandalone(record, images)
        if (standalone) return standalone
      }
      // A subagent's thread comes back with its parent's load, which replays the children.
      await this.open(record.parentId)
      return this.snapshot(sessionId, undefined, images)
    }
    const live = this.makeLive(record, true, 'starting')
    if (page && page.session.config.length > 0) {
      live.thread.session.config = this.deps.agents.restoreConfig(
        record.agentId,
        page.session.config,
        record,
      )
    }
    await this.runOpening(live)
    return this.snapshot(sessionId, undefined, images)
  }

  /**
   * 仅针对未缓存的已结束 agy 历史子代理：通过不带父会话标记的独立临时 agy 进程单条回放，
   * 写入本地 threads SQLite 后立刻关闭临时进程并卸载内存对象，绝不把老子代理灌入父进程。
   */
  private async loadAgySubagentStandalone(
    record: SessionRecord,
    images: ImageMode,
  ): Promise<SessionSnapshot | null> {
    let inflight = this.loadingSubagents.get(record.id)
    if (!inflight) {
      inflight = this.runLoadAgySubagentStandalone(record, images).finally(() =>
        this.loadingSubagents.delete(record.id),
      )
      this.loadingSubagents.set(record.id, inflight)
    }
    const captured = await inflight
    if (this.live.has(record.id)) return this.snapshot(record.id, undefined, images)
    if (this.deps.threads) {
      const page = await this.readPage(record, (store) => store.page(record.id, null, null, images))
      if (page && !isEmptyStoredThread(record, page.entries.length, page.from, page.older)) {
        return this.storedSnapshot(record, await this.hydratePage(record.id, page))
      }
    }
    return captured
  }

  private async runLoadAgySubagentStandalone(
    record: SessionRecord,
    images: ImageMode,
  ): Promise<SessionSnapshot | null> {
    if (this.live.has(record.id)) return null
    let runtime: AgentRuntime
    try {
      runtime = await this.deps.agents.ensureReady(record.agentId)
    } catch {
      return null
    }
    const { connection } = runtime
    if (!connection.loadStandaloneSubagent) return null
    if (this.live.has(record.id)) return null
    const temp = this.makeLive(record, this.records.has(record.id), 'starting')
    temp.replaying = true
    temp.unread = false
    this.attach(temp, connection)
    let loaded = false
    try {
      const projectPath = await this.cwdOf(temp)
      const attach = await this.attachOptions(temp.id, record, runtime)
      await connection.loadStandaloneSubagent(record.acpSessionId, projectPath, attach)
      loaded = true
      temp.replaying = false
      this.update(temp, { status: 'closed', error: null })
      this.persist(temp)
      if (this.deps.threads) {
        this.checkpoint(temp, { final: true })
        await temp.lastWrite.catch(() => false)
      }
      return await this.snapshot(temp.id, undefined, images)
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not load historical agy subagent ${record.id} standalone: ${(error as Error).message}`,
      )
      return null
    } finally {
      temp.replaying = false
      connection.unregister(record.acpSessionId, temp.target)
      if (loaded && runtime.init.capabilities.closeSession && !connection.isClosed) {
        await connection.closeSession(record.acpSessionId).catch((error: unknown) => {
          this.deps.diagnostics.log(
            'warn',
            `Could not close standalone agy subagent ${record.id}: ${(error as Error).message}`,
          )
        })
      }
      if (this.live.get(record.id) === temp) {
        this.dropLive(temp)
      }
    }
  }

  private runOpening(live: Live): Promise<void> {
    if (live.opening) return live.opening
    const run = this.reconnect(live)
      .catch(() => {
        // reconnect() already moved the session to failed or auth_required.
      })
      .finally(() => {
        live.opening = null
        this.refreshRelease(live)
      })
    live.opening = run
    return run
  }

  /**
   * A session imported from outside Kettu shows the prompt cache its last request there left, since
   * a replay never says when the latest request was.
   */
  private seedCache(live: Live): void {
    const usage = live.thread.session.usage
    const cache = live.record.cache
    if (!usage || usage.pending || usage.cache || !cache) return
    this.update(live, { usage: { ...usage, cache } })
  }

  /**
   * A session's first attach after it ran outside Kettu takes the model, effort, fast mode and mode
   * of its last request there, so the prompt cache that request left still matches. Full access is
   * not taken, which the thread says.
   */
  private async takeOutside(live: Live, connection: AgentConnection): Promise<void> {
    const outside = live.record.outside
    if (!outside || harnessOf(live.record.agentId) !== 'claude-code') return
    delete live.record.outside
    this.saveIndex()
    const { values, fullAccess } = outsideOptionValues(live.thread.session.config, outside)
    const config = await this.applyStartOptions(live, connection, values, {
      restore: true,
      stop: () => live.closing || this.live.get(live.id) !== live || connection.isClosed,
      resend: resentOnResume(live.record.agentId, values),
    })
    if (live.saved && !live.closing && this.live.get(live.id) === live) this.persist(live)
    if (!fullAccess) return
    const mode = config.find((option) => option.id === CLAUDE_OPTION_IDS.mode)
    const name =
      mode?.choices?.find((choice) => choice.value === mode.value)?.name ??
      String(mode?.value ?? '')
    this.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.nextId(live),
          severity: 'info',
          title: t('notice.fullAccessNotCarried.title'),
          description: t('notice.fullAccessNotCarried.description', { mode: name }),
          after: agentEntryBefore(live.thread),
        },
      },
    ])
  }

  /** `session/load`, replaying the history, or `session/resume` for an agent without it. */
  private async reconnect(live: Live): Promise<void> {
    const own = live.thread.session.config
    const carry = live.record.carry
    const takeover = isTakeoverCarry(carry)
    const hasOutside = Boolean(
      live.record.outside && harnessOf(live.record.agentId) === 'claude-code',
    )
    this.update(live, { status: 'starting', error: null })
    this.touch(live.id)
    let runtime: AgentRuntime
    try {
      runtime = await this.deps.agents.ensureReady(live.record.agentId)
    } catch (error) {
      throw this.failStart(live, error, { action: 'load' })
    }
    const caps = runtime.init.capabilities
    const { connection } = runtime
    const { acpSessionId } = live.record
    let projectPath: string
    try {
      projectPath = await this.cwdOf(live)
    } catch (error) {
      throw this.failStart(live, error, { action: 'load' })
    }
    const useLoad = caps.loadSession
    if (!useLoad && !caps.resumeSession) {
      throw this.failStart(
        live,
        new HostError(
          'agent_unavailable',
          t('session.cannotLoad', { agent: this.deps.agents.name(live.record.agentId) }),
        ),
        { action: 'load' },
      )
    }
    try {
      await this.refuseHeld(live.record.agentId, acpSessionId, live.record.configDir ?? null)
    } catch (error) {
      throw this.failStart(live, error, { action: useLoad ? 'load' : 'resume' })
    }
    const resumeMode = !takeover && !hasOutside ? this.savedModeOf(live, own) : undefined
    const resumeFullAccess =
      !takeover &&
      !hasOutside &&
      !live.startedMode &&
      live.routineMode === null &&
      live.routineScope === null &&
      typeof resumeMode === 'string' &&
      isFullAccessMode(resumeMode)
    const attachBase = await this.attachOptions(live.id, live.record, runtime)
    const afterCleanIdleRelease = this.cleanIdleReleased.delete(live.id)
    const attach: SessionOptions = {
      ...attachBase,
      ...(resumeFullAccess ? { fullAccess: true } : {}),
      ...(afterCleanIdleRelease ? { afterCleanIdleRelease: true } : {}),
    }
    // Remember whether this Kettu-created session is still empty before prepareReplay resets it.
    const canRenewEmpty =
      !live.record.imported && live.thread.order.length === 0 && (live.setAside ?? []).length === 0
    // Read before the replay empties the thread, which a write in flight may still be storing.
    const kept = useLoad ? await this.keptOrigins(live.id) : []
    this.attach(live, connection)
    let config: ConfigOption[]
    let resumed = false
    let renewed = false
    try {
      if (useLoad) {
        this.prepareReplay(live, connection)
        let setup
        try {
          setup = await connection.loadSession(acpSessionId, projectPath, attach)
        } catch (error) {
          this.finishReplay(live, false, kept)
          throw error
        }
        this.finishReplay(live, true, kept)
        config = setup.config
        resumed = !takeover
      } else {
        const setup = await connection.resumeSession(acpSessionId, projectPath, attach)
        config = setup.config
        resumed = !takeover
      }
    } catch (error) {
      const checked = this.otherConfig(live, error)
      if (
        canRenewEmpty &&
        error instanceof AgentRequestError &&
        unknownSession(error) &&
        checked === error
      ) {
        try {
          connection.unregister(acpSessionId, live.target)
          live.partial = false
          config = await this.renew(live, connection, attach)
          this.attach(live, connection)
          renewed = true
        } catch (renewError) {
          throw this.failStart(live, renewError, { action: 'create' })
        }
      } else {
        throw this.failStart(live, checked, { action: useLoad ? 'load' : 'resume' })
      }
    }
    const gone = (): boolean => live.closing || this.live.get(live.id) !== live
    if (gone()) return
    let wanted: ConfigOption[] = []
    if (!hasOutside) {
      const restored = await this.restoreAttachedConfig(live, connection, own, config, {
        takeover,
        carry,
        resumed,
        gone,
      })
      if (gone()) return
      if (connection.isClosed) {
        throw this.failStart(live, new AgentRequestError('closed', 'The agent connection closed'), {
          action: useLoad ? 'load' : 'resume',
        })
      }
      config = restored.config
      wanted = restored.wanted
    }
    this.opened(live, config)
    if (useLoad && !renewed) {
      this.seedCache(live)
      await this.noteOutsideTail(live.record)
      await this.takeOutside(live, connection)
    } else if (!useLoad && !renewed) {
      await this.takeOutside(live, connection)
      if (live.thread.order.length === 0) {
        this.emit(live, [
          {
            op: 'entry.add',
            entry: {
              kind: 'notice',
              id: this.nextId(live),
              severity: 'info',
              title: t('notice.historyUnavailable.title'),
              description: t('notice.historyUnavailable.description', {
                agent: this.deps.agents.name(live.record.agentId),
              }),
              after: agentEntryBefore(live.thread),
            },
          },
        ])
      }
      for (const child of this.descendants(live.id, 'subagent')) {
        const childLive = this.live.get(child.id)
        if (childLive) this.attach(childLive, connection)
      }
    }
    if (gone()) return
    live.failure = null
    this.deps.agents.signedIn(live.record.agentId)
    this.update(live, { status: 'ready', error: null })
    if (!hasOutside && !takeover && wanted.length > 0) {
      const modes = wanted.filter((option) => option.category === 'mode')
      if (lostValues(modes, config).length > 0) this.modeLost(live, lostValues(wanted, config))
    }
    this.touch(live.id)
    this.checkpoint(live)
  }

  /** Resets the parent's thread and every known subagent below it for a replay. */
  private prepareReplay(live: Live, connection: AgentConnection): void {
    live.replaying = true
    live.partial = false
    live.emptyReplay = false
    live.scope = newTurnScope()
    this.emit(live, [{ op: 'thread.reset' }])
    const isAgy = harnessOf(live.record.agentId) === 'antigravity'
    for (const record of this.descendants(live.id, 'subagent')) {
      const existing = this.live.get(record.id)
      // agy 全量回放不再把已完成的历史子代理强行灌回内存或清空其既有缓存，仅处理当前已在内存中的子代理。
      if (isAgy && !existing) continue
      const child = existing ?? this.makeLive(record, this.records.has(record.id), 'starting')
      child.replaying = true
      child.mentioned = false
      child.scope = newTurnScope()
      if (!isAgy) this.emit(child, [{ op: 'thread.reset' }])
      this.attach(child, connection)
    }
  }

  /**
   * After a replay, its messages get back the origins Kettu kept for them, and children it did not
   * mention are marked missing. After a failed one, every child goes back to the index, to come
   * back with the next attempt.
   */
  private finishReplay(live: Live, ok: boolean, kept: readonly StoredOrigin[]): void {
    live.replaying = false
    live.partial = !ok
    this.restoreOrigins(live, kept)
    this.restoreKept(live)
    if (ok && live.thread.order.length === 0) {
      live.emptyReplay = true
      this.deps.diagnostics.log(
        'warn',
        `Replay of ${live.record.agentId} session ${live.id} (${live.record.acpSessionId}) returned 0 entries; skipping empty thread cache`,
      )
    }
    const isAgy = harnessOf(live.record.agentId) === 'antigravity'
    for (const record of this.descendants(live.id, 'subagent')) {
      const child = this.live.get(record.id)
      if (!child) continue
      child.replaying = false
      this.restoreKept(child)
      if (ok && child.mentioned) {
        if (child.thread.session.status === 'starting') this.update(child, { status: 'ready' })
        this.touch(child.id)
        this.checkpoint(child)
        // agy 回放仅登记元数据卡片，结束后立刻排期从宿主内存卸载已完成子代理。
        if (isAgy) this.scheduleSubagentUnload(child, 0)
        continue
      }
      if (ok && !isAgy) this.missing.add(child.id)
      this.dropLive(child)
      if (this.records.has(child.id)) this.touch(child.id)
      else this.forget(child.id)
    }
  }

  /** The agent's configuration folder changed: its prepared sessions belong to the old one. */
  private configChanged(agentId: AgentId): void {
    for (const live of [...this.live.values()]) {
      if (live.record.agentId === agentId && live.prepared) void this.dropPrepared(live)
    }
  }

  /** The agent's start mode changed: its prepared sessions started in the old one. */
  startModeChanged(agentId: AgentId): void {
    this.configChanged(agentId)
  }

  /**
   * Kettu's memory was turned on or off: every prepared session started with the old setting, and
   * an open session that takes it ahead of its prompts gets it with its next one.
   */
  memorySwitched(): void {
    for (const live of [...this.live.values()]) {
      if (live.prepared) void this.dropPrepared(live)
      else if (live.record.memorySentTo !== undefined) {
        delete live.record.memorySentTo
        this.persist(live)
      }
    }
  }

  /**
   * The Marketplace's servers, their keys or its skills changed: the prepared sessions of each agent
   * for which `changed` holds started with the old ones. Open sessions keep theirs.
   */
  libraryChanged(changed: (agentId: AgentId) => boolean): void {
    const agentIds = new Set([...this.live.values()].map((live) => live.record.agentId))
    for (const agentId of agentIds) if (changed(agentId)) this.configChanged(agentId)
    this.libraryNotices()
  }

  /**
   * An attached session hears which of the library's servers were added or changed since its
   * agent attached, which reach it only when it attaches again.
   */
  private libraryNotices(): void {
    const print = this.deps.mcp?.libraryPrint
    if (!print) return
    for (const live of this.live.values()) {
      if (live.prepared || !live.libraryPrint || !live.connection) continue
      const before = live.libraryPrint
      const now = print(live.record)
      const changed = Object.keys(now).filter((name) => before[name] !== now[name])
      const shown = live.thread.session.mcpChanged ?? []
      if (changed.join('\0') !== shown.join('\0')) this.update(live, { mcpChanged: changed })
    }
  }

  /**
   * Use now: the session's agent lets go of it between turns, so its next attach, at the next
   * message or as the user types, has the library's servers as they are now. It does not attach
   * here, since a resumed Claude Code session only finishes attaching once a message is sent.
   */
  async applyLibrary(sessionId: string): Promise<void> {
    const live = this.live.get(sessionId)
    if (!live?.connection) return
    if (this.holdReason(live) !== null) {
      throw new HostError('busy', 'The session is busy; use the servers once its turn ends')
    }
    this.update(live, { mcpChanged: [] })
    this.release(live, 'library servers used now')
    await this.releasing.get(live.id)
  }

  /**
   * The mode option set to the start mode the settings name for the agent, for a session the
   * agent starts or the window prepares; nothing when there is none, so the agent's own stays.
   */
  private startModeOf(agentId: AgentId): Record<string, string> {
    const mode = startModeIn(this.deps.settings(), agentId)
    const optionId = modeOptionId(agentId)
    return mode === undefined || optionId === null ? {} : { [optionId]: mode }
  }

  /** Known permission mode option ids for `agentId`, including cached and synthetic mode ids. */
  private modeOptionIdsOf(agentId: AgentId, config?: readonly ConfigOption[]): Set<string> {
    const ids = new Set<string>([SYNTHETIC_MODE_ID])
    const canonical = modeOptionIdFor(agentId)
    if (canonical !== null) ids.add(canonical)
    for (const option of config ?? this.deps.options?.get(agentId)?.config ?? []) {
      if (option.category === 'mode') ids.add(option.id)
    }
    return ids
  }

  /**
   * Resolves the permission mode a child sub-session inherits from `parentId`, reading live memory
   * or falling back to the persisted thread store when the parent is closed.
   */
  private async inheritedParentModeOf(
    parentId: string,
    targetAgentId: AgentId,
    targetConfig?: readonly ConfigOption[],
  ): Promise<Record<string, string>> {
    const parent = this.live.get(parentId)?.record ?? this.records.get(parentId)
    if (!parent) return {}
    const parentConfig = await this.toolConfig(parent)
    const resolved = resolveInheritedParentMode({
      parentAgentId: parent.agentId,
      parentConfig,
      targetAgentId,
      targetConfig,
      allowFullAccess: this.allowsAgentFullAccess(targetAgentId),
    })
    return resolved ? { [resolved.optionId]: resolved.value } : {}
  }

  /** Whether a manual `setConfigOption` on `live` should persist to `AgentOptionsStore.remembered`. */
  private shouldRememberOption(live: Live, option: ConfigOption): boolean {
    if (option.category !== 'mode') return true
    return (
      live.routineScope === null &&
      live.routineMode === null &&
      live.record.origin !== 'task' &&
      live.record.origin !== 'bot_work'
    )
  }

  private allowsAgentFullAccess(agentId: AgentId): boolean {
    if (typeof this.deps.agents.offersFullAccess === 'function') {
      return this.deps.agents.offersFullAccess(agentId)
    }
    return harnessOf(agentId) === 'claude-code' ? allowsClaudeBypass() : true
  }

  /** Strips any permission mode option so scoped sessions never start in a broader mode. */
  private scopedStartValues(
    agentId: AgentId,
    values: Record<string, string | boolean>,
  ): Record<string, string | boolean> {
    const modeIds = this.modeOptionIdsOf(agentId)
    let filtered: Record<string, string | boolean> | null = null
    for (const optionId of modeIds) {
      if (!(optionId in values)) continue
      filtered ??= { ...values }
      delete filtered[optionId]
    }
    return filtered ?? values
  }

  /**
   * Builds start option values for a Bot session by overlaying explicit Bot `model`/`effort`
   * picks onto `base` (remembered/extra options). Clears any remembered option of the same
   * category so stale harness-specific keys (such as `effort`, `reasoning_effort`, or `thinking`)
   * never fight the explicit Bot setting, and prefers the cached real option id when available.
   */
  private buildBotStartOptions(
    agentId: AgentId,
    base: Readonly<Record<string, string | boolean>>,
    overrides: { model?: string | null; effort?: string | null },
  ): {
    values: Record<string, string | boolean>
    explicitCategories: Set<ConfigOption['category']>
    explicitKeys: Set<string>
  } {
    const values: Record<string, string | boolean> = { ...base }
    const explicitCategories = new Set<ConfigOption['category']>()
    const explicitKeys = new Set<string>()
    const cached = this.deps.options?.get(agentId)
    const knownOptions: ConfigOption[] = [
      ...(cached?.config ?? []),
      ...Object.values(cached?.levels ?? {}),
    ]

    if (overrides.model) {
      explicitCategories.add('model')
      const modelOpt = cached?.config.find((o) => o.category === 'model')
      for (const opt of knownOptions) {
        if (opt.category === 'model') delete values[opt.id]
      }
      delete values.model
      const key = modelOpt?.id ?? 'model'
      values[key] = overrides.model
      explicitKeys.add(key)
    }

    if (overrides.effort) {
      explicitCategories.add('thought_level')
      const effortOpt =
        cached?.config.find((o) => o.category === 'thought_level') ??
        knownOptions.find((o) => o.category === 'thought_level')
      for (const opt of knownOptions) {
        if (opt.category === 'thought_level') delete values[opt.id]
      }
      delete values.thought_level
      delete values.effort
      delete values.reasoning_effort
      delete values.thinking
      const key = effortOpt?.id ?? 'thought_level'
      values[key] = overrides.effort
      explicitKeys.add(key)
    }

    return { values, explicitCategories, explicitKeys }
  }

  /**
   * Synchronizes updated Bot `model` / `effort` settings onto an already-live idle Bot main
   * session without cold-starting closed agents, interrupting active turns, or overwriting the
   * user's global remembered options.
   */
  async syncBotModelOptions(
    sessionId: string,
    changes: { model?: string | null; effort?: string | null },
  ): Promise<void> {
    if (!changes.model && !changes.effort) return
    if (!this.has(sessionId)) return
    const live = this.live.get(sessionId)
    if (!live || !live.connection || live.thread.session.status !== 'ready' || live.turn !== null) {
      return
    }
    if (changes.model) {
      const resolved = resolveStartOption(live.thread.session.config, 'model', changes.model)
      if (
        resolved &&
        isValueOf(resolved.option, resolved.value) &&
        resolved.option.value !== resolved.value
      ) {
        await this.setConfigOptionInternal(sessionId, resolved.option.id, resolved.value, {
          remember: false,
        })
      }
    }
    if (changes.effort) {
      const latest = this.live.get(sessionId)
      if (
        !latest ||
        !latest.connection ||
        latest.thread.session.status !== 'ready' ||
        latest.turn !== null
      ) {
        return
      }
      const resolved = resolveStartOption(
        latest.thread.session.config,
        'thought_level',
        changes.effort,
      )
      if (
        resolved &&
        isValueOf(resolved.option, resolved.value) &&
        resolved.option.value !== resolved.value
      ) {
        await this.setConfigOptionInternal(sessionId, resolved.option.id, resolved.value, {
          remember: false,
        })
      }
    }
  }

  /**
   * Whether a session takes full access from `values` (or inherits/resolves Full access from a
   * same-scope parent session or task permission policy), so its agent can open it in full access
   * at once without an extra restart; routines, scoped Bot sessions, plugins, and cross-scope
   * starts never do.
   */
  private startsInFullAccess(live: Live, values: Record<string, string | boolean>): boolean {
    if (live.routineMode !== null || live.routineScope !== null) return false
    const { agentId } = live.record
    const optionId = modeOptionId(agentId)
    if (optionId === null) return false
    if (live.startedMode) {
      const harness = harnessOf(agentId)
      if (!isRanked(harness)) return false
      const hold = live.startedMode
      if (hold.scope !== 'same-scope') return false
      if (!this.allowsAgentFullAccess(agentId)) return false
      if (hold.starter === FULL_ACCESS_RANK) {
        const ceiling = hold.ceiling ?? hold.starter
        const desired = hold.wanted ?? inheritedMode(harness, ceiling, { allowFullAccess: true })
        return isFullAccessMode(startedMode(harness, desired, ceiling, { allowFullAccess: true }))
      }
      if (hold.starter === null) {
        const ceiling = hold.ceiling ?? FULL_ACCESS_RANK
        const rememberedRaw = this.deps.options?.rememberedOf(agentId)?.[optionId]
        const fallback =
          startModeIn(this.deps.settings(), agentId) ??
          (typeof rememberedRaw === 'string' ? rememberedRaw : null) ??
          defaultMode(harness)
        const desired = hold.wanted ?? fallback
        return isFullAccessMode(startedMode(harness, desired, ceiling, { allowFullAccess: true }))
      }
      return false
    }
    const mode = values[optionId]
    return this.allowsAgentFullAccess(agentId) && typeof mode === 'string' && isFullAccessMode(mode)
  }

  private exitDetailOf(
    agentId: AgentId,
    info?: ExitInfo | null,
    errorMessage?: string,
  ): AgentExitDetail {
    const ctx = this.deps.agents.exitContext?.(agentId)
    const stderr = ctx ? ctx.stderr : this.deps.diagnostics.stderrText(agentId).toString()
    return {
      info: info ?? ctx?.info ?? null,
      stderr,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      diskFull: this.isDiskFull,
    }
  }

  /**
   * The agent exited unexpectedly: a running turn ends with a notice, and every session it held
   * goes back to closed with its thread stored, to attach again when it is used. Nothing restarts
   * the agent, so a crash never brings back sessions no one is using.
   */
  private agentExited(agentId: AgentId, info?: ExitInfo): void {
    const name = this.deps.agents.name(agentId)
    const notice = stoppedNotice(name, this.exitDetailOf(agentId, info))
    const held: SessionRecord[] = []
    for (const live of [...this.live.values()]) {
      if (live.record.agentId !== agentId) continue
      // New session prepares another once it needs one.
      if (live.prepared) {
        void this.dropPrepared(live, { agentGone: true })
        continue
      }
      // A session takes its connection only once it has attached, so its turn was never sent.
      const attaching = live.connection === null
      live.connection = null
      // Its background work and ephemeral extension UI ended with its process.
      this.endBackground(live)
      this.clearExtensionUi(live)
      this.clearPendingConfig(live)
      live.agentTurn = false
      const status = live.thread.session.status
      if (!CONNECTED.has(status) || status === 'starting' || status === 'auth_required') continue
      const turn = live.turn?.ended === false ? live.turn : null
      // Its attach fails with the exit and ends the turn as a failed attach does, so Retry sends
      // the prompt that never went out, and only once that attach has settled.
      if (turn && attaching) continue
      const cut = turn !== null && !turn.cancelRequested
      if (turn && !cut) {
        // The user had stopped it, so it ends stopped rather than cut short. The session closes
        // with its agent, so a prompt Send now chose waits first in the paused queue.
        live.sendNext = false
        live.sendNextInterSession = false
        this.endTurn(live, turn, 'cancelled', null)
      } else if (turn) {
        const givenBack = agentAddedNothing(live.thread, turn.entryId)
        if (givenBack) turn.attachments = []
        this.finishTurn(live, turn, null)
        live.cutNoticeId = null
        this.emit(live, [
          {
            op: 'entry.add',
            entry: {
              kind: 'notice',
              id: this.nextId(live),
              severity: 'error',
              ...notice,
              after: agentEntryBefore(live.thread),
            },
          },
        ])
        if (givenBack) this.giveBack(live, turn)
      } else if (live.cutNoticeId !== null) {
        // failTurn won the race against the exit event; enrich its notice now that exit info arrived.
        const cutNoticeId = live.cutNoticeId
        live.cutNoticeId = null
        const existing = live.thread.byId[cutNoticeId]
        if (
          notice.description &&
          existing?.kind === 'notice' &&
          existing.cause === 'agent_stopped' &&
          existing.description !== notice.description
        ) {
          this.emit(live, [
            {
              op: 'entry.update',
              id: cutNoticeId,
              changes: { description: notice.description },
            },
          ])
          if (live.record.lastTurn?.reason === 'failed') {
            live.record.lastTurn = this.failedTurn(
              live,
              `${notice.title}: ${notice.description}`,
              this.now(),
            )
            this.persist(live)
          }
        }
      }
      this.clearPermissions(live, 'withdrawn')
      live.childRunning = false
      if (cut) {
        const now = this.now()
        this.update(live, { updatedAt: now })
        if (this.inFront(live.id)) live.record.lastViewedAt = now
        const stopped: { message: string; detail?: string } = {
          message: notice.title,
          ...(notice.description ? { detail: notice.description } : {}),
        }
        if (turn) {
          live.record.lastTurn = this.failedTurn(
            live,
            notice.description ? `${notice.title}: ${notice.description}` : notice.title,
            now,
          )
          this.planContinue(live.record)
        }
        this.persist(live)
        const routineTurn =
          (turn
            ? this.reportRun(live, { stopReason: null, error: stopped, usage: null, turn })
            : false) || this.reportStep(live)
        this.resolveAutoFixTurn(live.id, { ok: false, error: stopped.message })
        if (!routineTurn) {
          this.deps.events.attention(
            live.id,
            'error',
            this.titleOf(live),
            notice.description ?? notice.title,
          )
        }
      }
      held.push(live.record)
    }
    this.syncIdleRelease()
    // With no connection, closing waits for nothing, so no request comes in between.
    this.closeAll(held, true).catch((error: unknown) => {
      this.deps.diagnostics.log(
        'warn',
        `Could not close sessions of ${agentId}: ${(error as Error).message}`,
      )
    })
    this.updateBadge()
  }

  /**
   * The agent's sign-in or account changed: drops prepared sessions, releases every idle live
   * session of `agentId` so its next turn starts a fresh process with the new credentials, and
   * defers release of busy or held sessions until they become idle.
   */
  private async accountChanged(agentId: AgentId): Promise<void> {
    const waits: Promise<void>[] = []
    for (const live of [...this.live.values()]) {
      if (live.record.agentId !== agentId || live.record.origin === 'subagent') continue
      if (live.prepared) {
        waits.push(this.dropPrepared(live).catch(() => {}))
        continue
      }
      if (this.releasing.has(live.id)) {
        waits.push(this.releasing.get(live.id)!)
        continue
      }
      if (live.closing) continue
      if (!live.connection && !live.opening && !live.attaching) continue
      if (!this.canReopen(live)) continue
      if (
        live.thread.session.status === 'auth_required' &&
        !live.turn &&
        !live.agentTurn &&
        !live.opening &&
        !live.attaching &&
        !live.rewinding &&
        !live.background &&
        live.scheduled === 0 &&
        waitingCount(live) === 0 &&
        this.workingSubagents(live).length === 0
      ) {
        // Detach the stale connection while keeping the auth_required failure so retry reconnects.
        waits.push(this.detachStale(live))
        continue
      }
      if (live.saved && this.holdReason(live) === null) {
        live.releaseAfterIdle = null
        this.release(live, ACCOUNT_CHANGED_REASON)
        const run = this.releasing.get(live.id)
        if (run) waits.push(run)
        continue
      }
      live.releaseAfterIdle = ACCOUNT_CHANGED_REASON
    }
    if (waits.length > 0) await Promise.all(waits)
  }

  /** Whether releasing this session lets the next turn attach a fresh process and continue it. */
  private canReopen(live: Live): boolean {
    if (live.record.acpSessionId === '') return true
    const runtime = this.deps.agents.runtime(live.record.agentId)
    if (!runtime) return true
    const { resumeSession, loadSession } = runtime.init.capabilities
    return resumeSession || loadSession
  }

  /** Closes a stale connection on a live session that stays in memory (e.g. awaiting retry). */
  private async detachStale(live: Live): Promise<void> {
    live.releaseAfterIdle = null
    if (!live.connection) {
      if (live.detaching) await live.detaching.catch(() => {})
      return
    }
    const prev = live.detaching
    const parent = this.letGo(live)
    const tracked = (async () => {
      if (prev) await prev.catch(() => {})
      const children = this.descendants(live.id, 'subagent')
      if (children.length > 0) await this.closeAll(children, true).catch(() => {})
      await parent
      this.deps.agents.sessionsChanged(live.record.agentId)
    })()
    live.detaching = tracked
    try {
      await tracked
    } finally {
      if (live.detaching === tracked) live.detaching = null
      this.refreshRelease(live)
    }
  }

  private agentSignedIn(agentId: AgentId): void {
    for (const live of [...this.live.values()]) {
      if (live.record.agentId !== agentId) continue
      this.settleSignInNotices(live)
      if (live.record.origin !== 'subagent' && live.thread.session.status === 'auth_required') {
        void this.retry(live.id).catch(() => {})
      }
    }
    for (const [portId, slot] of [...this.preparedSlots]) {
      const refused = slot.refused
      if (refused?.agentId !== agentId) continue
      slot.refused = null
      this.prepare(refused, portId).catch(() => {})
    }
  }

  /** The thread's sign-in notices say the agent is signed in now, instead of asking for it. */
  private settleSignInNotices(live: Live): void {
    const ids = live.signInNotices.filter((id) => live.thread.byId[id]?.kind === 'notice')
    live.signInNotices = []
    if (ids.length === 0) return
    const agent = this.deps.agents.name(live.record.agentId)
    const changes = {
      severity: 'info' as const,
      title: t('notice.signedIn.title', { agent }),
      // A description is replaced rather than dropped, since a patch sent as JSON drops undefined.
      description: t('notice.signedIn.description'),
    }
    this.emit(
      live,
      ids.map((id) => ({ op: 'entry.update', id, changes })),
    )
  }

  /**
   * Re-runs what failed: the sign-in retry, a resume, a load after a failed resume, or the latest
   * turn of a message, failed or refused by the model provider for want of credit.
   */
  async retry(sessionId: string, portId?: string): Promise<void> {
    this.assertRegistered(sessionId)
    // A subagent recovers with its parent; its own failures are the agent's to retry.
    if (this.recordOf(sessionId).origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.noRetry'))
    }
    let live = this.live.get(sessionId)
    if (!live) {
      const snapshot = await this.open(sessionId)
      const reopened = this.live.get(sessionId)
      if (reopened) {
        live = reopened
        // open() already attempted runOpening(); only continue to resend a retryable turn.
        if (
          !canSend(live.thread.session.status) ||
          (!retryableTurn(live.thread) && !trailingRetryableNotice(live.thread))
        ) {
          return
        }
      } else {
        // A failed turn is sent again after a restart too, from its stored thread. If the latest
        // page was cut at PAGE_LIMIT before the turn's user prompt, revive the full thread first.
        const thread = threadFromSnapshot(snapshot)
        if (
          !retryableTurn(thread) &&
          !(snapshot.older !== null && hasTrailingRetryableNotice(thread))
        ) {
          return
        }
        live = await this.revive(sessionId)
      }
    }
    if (live.opening) return live.opening
    const status = live.thread.session.status
    const failed = canSend(status) ? retryableTurn(live.thread) : null
    if (failed) {
      live.used = true
      if (failedAfterTurnEnd(live.thread, failed)) {
        // The opening user prompt already settled before a background wakeup failed; resume in
        // place instead of resending a stale prompt from an earlier turn segment.
        this.startTurn(
          live,
          [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
          this.now(),
          null,
          portId,
        )
        return
      }
      // The same prompt again, under its own entry; the turn attaches the session if it has to.
      this.startTurn(
        live,
        failed.prompt.content,
        this.now(),
        failed.prompt.id,
        portId,
        this.isInterSessionEntry(live.thread, failed.prompt),
      )
      return
    }
    if (canSend(status) && trailingRetryableNotice(live.thread)) {
      live.used = true
      this.startTurn(
        live,
        [{ type: 'text', text: RETRY_CONTINUE_PROMPT }],
        this.now(),
        null,
        portId,
      )
      return
    }
    const failure = live.failure
    if (status !== 'failed' && status !== 'auth_required') return
    if (this.deps.agents.status(live.record.agentId).state === 'failed') {
      await this.deps.agents.retry(live.record.agentId).catch(() => {})
      // A retry that came in meanwhile took the session: it sends what is left, once.
      const taken = live.thread.session.status
      if ((taken !== 'failed' && taken !== 'auth_required') || live.failure !== failure) return
    }
    switch (failure?.action) {
      case 'create':
        this.update(live, { status: 'starting', error: null })
        this.touch(live.id)
        await this.startNew(live).catch(() => {})
        return
      case 'prompt':
        // The turn attaches the session again if it has to.
        this.update(live, { status: 'ready', error: null })
        this.startTurn(
          live,
          failure.content,
          this.now(),
          failure.entryId,
          portId,
          failure.interSession === true,
        )
        return
      case 'load':
      case 'resume':
        // "Reopen": a resume that failed falls back to replaying the history.
        await this.runOpening(live)
        return
      default:
        if (!live.record.acpSessionId) {
          this.update(live, { status: 'starting', error: null })
          this.touch(live.id)
          await this.startNew(live).catch(() => {})
        } else {
          await this.runOpening(live)
        }
    }
  }

  // Releasing: an idle session lets its agent go, so a Claude Code CLI runs only for the sessions
  // in use. Its thread is stored, and it attaches again with `session/resume` once used.

  /**
   * Why a session needs its agent now, or null: work runs, waits for the user, or runs on unseen.
   * Once the agent listed its background work, that list alone says whether subagents run, so a
   * subagent whose end never came does not keep the agent; one waiting for the user still does.
   */
  private holdReason(live: Live): string | null {
    const { status } = live.thread.session
    if (status !== 'ready' && status !== 'closed') return status
    if (live.turn || live.agentTurn) return 'turn'
    if (live.opening || live.attaching) return 'attach'
    if (live.detaching) return 'detach'
    if (live.deliveringInterSession || live.interSessionTimer !== null) return 'inter-session'
    if (live.rewinding) return 'rewind'
    if (live.switchingBranch) return 'branch'
    if (live.background) return 'background'
    if (live.scheduled > 0) return 'scheduled'
    if (waitingCount(live) > 0) return 'waiting'
    if (this.contextRuns.has(live.id)) return 'context'
    if (this.sideRuns.has(live.id)) return 'side question'
    const [first] = this.workingSubagents(live)
    if (first) return first.waiting ? 'subagent waiting' : 'subagent'
    if (this.deps.botMainHasActiveWork?.(live.id)) return 'bot work'
    return null
  }

  private holdsAgent(live: Live): boolean {
    return this.holdReason(live) !== null
  }

  /**
   * The session's subagents that run or wait for the user. Once the agent listed its background
   * work, a running one counts only while that list says work runs.
   */
  private workingSubagents(live: Live): { child: Live; waiting: boolean }[] {
    const out: { child: Live; waiting: boolean }[] = []
    for (const record of this.descendants(live.id, 'subagent')) {
      const child = this.live.get(record.id)
      if (!child) continue
      const childStatus = child.thread.session.status
      if (child.permissions.size > 0 || childStatus === 'awaiting_permission') {
        out.push({ child, waiting: true })
        continue
      }
      if (live.backgroundListed && !live.background) continue
      if (
        child.childRunning ||
        child.background ||
        childStatus === 'running' ||
        childStatus === 'starting'
      ) {
        out.push({ child, waiting: false })
      }
    }
    return out
  }

  /**
   * What a top-level session currently runs in the background (both between turns and while a turn
   * is active), by its agent's reports, for the composer live dock and idle sidebar rows; null
   * when the session is inactive or nothing runs in the background.
   */
  private stillRunning(live: Live): StillRunning | null {
    const { status, waitingBackground } = live.thread.session
    if (live.record.origin === 'subagent') return null
    const idleWaiting = status === 'running' && waitingBackground === true
    if (status !== 'ready' && status !== 'running' && status !== 'awaiting_permission') {
      return null
    }
    let commands = 0
    let monitors = 0
    let scheduled = 0
    for (const task of live.thread.session.background ?? []) {
      if (task.status !== 'running') continue
      if (task.schedule?.mode === 'timer' || task.schedule?.mode === 'cron') scheduled++
      else if (task.kind === 'monitor') monitors++
      else commands++
    }
    const totalScheduled = Math.max(scheduled, live.scheduled)
    const subagents = this.workingSubagents(live).length
    if (commands + monitors + totalScheduled + subagents === 0) {
      return idleWaiting ? { commands: 0, subagents: 0, reportsBack: true, unnamed: true } : null
    }
    return {
      commands,
      subagents,
      ...(monitors > 0 ? { monitors } : {}),
      ...(totalScheduled > 0 ? { scheduled: totalScheduled } : {}),
      reportsBack: idleWaiting || live.connection?.reportsBack === true,
    }
  }

  /** Sends the session's summary again once its running background work changed. */
  private showStillRunning(live: Live): void {
    if (JSON.stringify(this.stillRunning(live)) !== live.stillShown) this.touch(live.id)
  }

  /** What the session runs beside a turn, as `holdReason` counts it; null when nothing. */
  private backgroundWork(live: Live): BackgroundWork | null {
    const commands: string[] = []
    const tasks: string[] = []
    let listedScheduled = 0
    for (const task of live.thread.session.background ?? []) {
      if (task.status !== 'running') continue
      if (task.schedule?.mode === 'timer' || task.schedule?.mode === 'cron') {
        listedScheduled++
        tasks.push(task.title)
      } else {
        ;(task.kind === 'shell' ? commands : tasks).push(task.title)
      }
    }
    const subagents = this.workingSubagents(live).map(
      ({ child }) =>
        child.thread.session.subagent?.description ??
        child.thread.session.title ??
        t('session.untitled'),
    )
    const extraScheduled = Math.max(0, live.scheduled - listedScheduled)
    const named = commands.length + tasks.length + subagents.length > 0
    const unnamed = live.background && !named
    if (!named && !unnamed && extraScheduled === 0) return null
    return { commands, tasks, subagents, scheduled: extraScheduled, unnamed }
  }

  /** What ending the session's agent would stop; null when nothing runs. */
  private workOf(live: Live): RunningWork | null {
    const status = live.thread.session.status
    const turn = live.turn !== null || status === 'running'
    const waiting = waitingCount(live)
    const background = this.backgroundWork(live)
    if (!turn && waiting === 0 && !background) return null
    return {
      sessionId: live.id,
      agentId: live.record.agentId,
      title:
        live.record.customTitle ?? sanitizedTitle(live.thread.session.title ?? live.record.title),
      turn,
      waiting,
      commands: background?.commands ?? [],
      tasks: background?.tasks ?? [],
      subagents: background?.subagents ?? [],
      scheduled: background?.scheduled ?? 0,
      unnamed: background?.unnamed ?? false,
    }
  }

  /**
   * What ending these sessions and their sub-sessions would stop, for the ones with any: a session
   * not in memory runs nothing. Subagents count with the session that started them.
   */
  runningWork(sessionIds: readonly string[]): RunningWork[] {
    const seen = new Set<string>()
    const out: RunningWork[] = []
    for (const id of sessionIds) {
      const record = this.live.get(id)?.record ?? this.records.get(id)
      if (!record) continue
      for (const item of [record, ...this.descendants(id)]) {
        if (item.origin === 'subagent' || seen.has(item.id)) continue
        seen.add(item.id)
        const live = this.live.get(item.id)
        const work = live ? this.workOf(live) : null
        if (work) out.push(work)
      }
    }
    return out
  }

  /**
   * Live or stored usage for each known session in `sessionIds`, in request order with duplicates
   * collapsed. Unknown sessions are omitted; known sessions with no recorded usage return `null`.
   */
  async usages(sessionIds: readonly string[]): Promise<SessionUsageItem[]> {
    const unique: string[] = []
    const seen = new Set<string>()
    const storedIds: string[] = []
    for (const id of sessionIds) {
      if (seen.has(id)) continue
      seen.add(id)
      if (this.live.has(id)) {
        unique.push(id)
      } else if (this.records.has(id)) {
        unique.push(id)
        storedIds.push(id)
      }
    }
    const stored =
      storedIds.length > 0 && this.deps.threads ? await this.deps.threads.usages(storedIds) : {}
    return unique.map((sessionId) => {
      const live = this.live.get(sessionId)
      return {
        sessionId,
        usage: live ? live.thread.session.usage : (stored[sessionId] ?? null),
      }
    })
  }

  /** The session a subagent's work belongs to, which is released with its subagents. */
  private rootOf(live: Live): Live | null {
    let current = live
    while (current.record.origin === 'subagent' && current.record.parentId) {
      const parent = this.live.get(current.record.parentId)
      if (!parent) return null
      current = parent
    }
    return current
  }

  /** Arms the release of the session `from` belongs to, from when it became idle and hidden. */
  private refreshRelease(from: Live): void {
    this.deps.agents.sessionActivityChanged?.(from.record.agentId)
    const live = this.rootOf(from)
    if (!live) return
    this.showStillRunning(live)
    if (live.releaseTimer) {
      clearTimeout(live.releaseTimer)
      live.releaseTimer = null
    }
    if (this.stopped || live.closing || !live.saved || live.record.origin === 'subagent') return
    const held = this.holdReason(live)
    if (held !== null) {
      live.idleSince = null
      // A turn is no news; what keeps an idle session's agent is.
      if (held !== live.held && held !== 'turn' && held !== 'running') {
        this.deps.diagnostics.event(live.record.agentId, 'session held', `${live.id}: ${held}`)
      }
      live.held = held
      return
    }
    live.held = null
    const now = this.now()
    live.idleSince ??= now
    const plan = this.releaseAt(live, now)
    if (plan) {
      const { due, why } = plan
      live.releaseTimer = setTimeout(
        () => {
          live.releaseTimer = null
          if (this.live.get(live.id) !== live) return
          if (this.now() >= due && !live.closing && !this.holdsAgent(live)) this.release(live, why)
          else this.refreshRelease(live)
        },
        Math.max(0, due - now),
      )
    }
    if (this.deps.idleRelease && PER_SESSION_IDLE_HARNESSES.has(harnessOf(live.record.agentId))) {
      this.checkIdleLimitSoon()
    }
  }

  /**
   * When an idle session lets its agent go, and why; null while nothing ends it for idleness.
   * Claude Code's follow the idle rule; per-session CLI harnesses also tighten under memory
   * pressure, while the rest follow `timings`.
   */
  private releaseAt(live: Live, now: number): { due: number; why: string } | null {
    if (live.releaseAfterIdle !== null) {
      return { due: now, why: live.releaseAfterIdle }
    }
    const idleSince = live.idleSince ?? now
    const { releaseHiddenMs, releaseShownMs, releaseUnusedMs } = this.timings
    if (!live.used) return { due: idleSince + releaseUnusedMs, why: 'unused' }
    const front = this.inFront(live.id)
    const hiddenFrom = Math.max(idleSince, live.hiddenSince ?? now)
    const idle = this.deps.idleRelease
    const harness = harnessOf(live.record.agentId)
    if (!idle || harness !== 'claude-code') {
      if (harness === 'antigravity' || harness === 'codebuddy') {
        const rule = idle?.rule()
        if (rule?.now) return { due: now, why: 'memory critical' }
        const tight = idle?.memoryState() === 'tight' && rule
        const shownMs = tight ? Math.min(releaseShownMs, rule.inView * MINUTE) : releaseShownMs
        const hiddenMs = tight
          ? Math.min(releaseHiddenMs, rule.outOfView * MINUTE)
          : releaseHiddenMs
        let due = front ? idleSince + shownMs : hiddenFrom + hiddenMs
        let why = front
          ? tight && shownMs < releaseShownMs
            ? 'memory tight'
            : 'idle in view'
          : 'out of view'
        // Recycle a long-lived agy process once it has completed enough subagents and sits idle;
        // the session stays open in the UI and resumes in a clean process on the next prompt.
        if (
          harness === 'antigravity' &&
          live.agyCompletedSubagentIds.size >= this.timings.agyRecycleSubagents
        ) {
          const recycleDue = idleSince + this.timings.releaseAgySubagentMs
          if (recycleDue < due) {
            due = recycleDue
            why = 'subagent recycle'
          }
        }
        return { due, why }
      }
      return front
        ? { due: idleSince + releaseShownMs, why: 'idle in view' }
        : { due: hiddenFrom + releaseHiddenMs, why: 'out of view' }
    }
    const rule = idle.rule()
    if (!rule) return null
    if (rule.now) return { due: now, why: 'memory critical' }
    const expiry = cacheExpiresAt(live)
    // Never sooner than the shortest wait, as when an attach sent nothing to renew the cache.
    const floor = idleSince + releaseUnusedMs
    // On a version whose resumes lost the cache, a released session would write it all again.
    if (expiry !== null && this.cacheGuarded(live)) {
      return { due: Math.max(expiry, floor), why: 'cache expired' }
    }
    let due = front ? idleSince + rule.inView * MINUTE : hiddenFrom + rule.outOfView * MINUTE
    let why = front ? 'idle in view' : 'out of view'
    // Past it the next turn writes the whole context again anyway, and the process saves little.
    if (expiry !== null && expiry < due) {
      due = expiry
      why = 'cache expired'
    }
    return { due: Math.max(due, floor), why }
  }

  /** Its version lost the cache on resumes, so it keeps its agent until the cache expires. */
  private cacheGuarded(live: Live): boolean {
    const idle = this.deps.idleRelease
    if (!idle || idle.memoryState() === 'critical') return false
    return idle.guard.holds(live.harnessVersion)
  }

  /** A per-session CLI session whose agent runs and is idle, which the idle limit counts. */
  private idleProcess(live: Live): boolean {
    return (
      live.record.origin !== 'subagent' &&
      PER_SESSION_IDLE_HARNESSES.has(harnessOf(live.record.agentId)) &&
      live.saved &&
      !live.prepared &&
      !live.closing &&
      !this.releasing.has(live.id) &&
      live.connection !== null &&
      live.thread.session.status === 'ready' &&
      this.holdReason(live) === null
    )
  }

  private checkIdleLimitSoon(): void {
    if (this.limitCheck) return
    this.limitCheck = true
    queueMicrotask(() => {
      this.limitCheck = false
      this.checkIdleLimit()
    })
  }

  /**
   * Over the rule's limit, the least recently used idle sessions let their agent go: those out of
   * view by when they left it or went idle, then those in view by how long they have been idle.
   */
  private checkIdleLimit(): void {
    const limit = this.deps.idleRelease?.rule()?.limit
    if (limit === null || limit === undefined || this.stopped) return
    const idle = [...this.live.values()].filter((live) => this.idleProcess(live))
    let over = idle.length - limit
    if (over <= 0) return
    const now = this.now()
    const order = (live: Live): [number, number] =>
      this.inFront(live.id)
        ? [1, live.idleSince ?? now]
        : [0, Math.max(live.idleSince ?? now, live.hiddenSince ?? now)]
    idle.sort((a, b) => {
      const [frontA, atA] = order(a)
      const [frontB, atB] = order(b)
      return frontA - frontB || atA - atB
    })
    for (const live of idle) {
      if (over <= 0) break
      if (
        harnessOf(live.record.agentId) === 'claude-code' &&
        this.cacheGuarded(live) &&
        (cacheExpiresAt(live) ?? 0) > now
      ) {
        continue
      }
      over--
      this.release(live, 'over limit')
    }
  }

  /** The idle rule, the memory state or a fallback changed: every idle session is armed again. */
  idleRulesChanged(): void {
    for (const live of this.live.values()) {
      if (live.record.origin !== 'subagent') this.refreshRelease(live)
    }
  }

  /** Keeps idle-release memory polling active only while at least one local session has a connection. */
  private syncIdleRelease(): void {
    const idle = this.deps.idleRelease
    if (!idle) return
    for (const live of this.live.values()) {
      if (live.connection !== null) {
        idle.setActive(true)
        return
      }
    }
    idle.setActive(false)
  }

  /**
   * Notes the harness version a session attached on, and for a resume within its prompt cache's
   * lifetime, that its first request is to say how much of the cache it read.
   */
  private attachedOn(live: Live, version: string | undefined, resumed: boolean): void {
    live.resumeRead = null
    if (version === undefined) return
    live.harnessVersion = version
    const idle = this.deps.idleRelease
    if (!idle) return
    if (idle.guard.seen(live.record.agentId, version)) {
      this.deps.diagnostics.log('info', `Claude Code is now ${version}: the cache fallback ended`)
      idle.notify()
    }
    // A session the quit let go, not an idle release, says nothing about releasing: across runs
    // the agent may start with other servers and instructions.
    const released = this.idleReleased.delete(live.id)
    const usage = live.thread.session.usage
    const cache = usage?.cache
    if (!resumed || !released || !cache || !usage.used) return
    const expiresAt = cacheExpiresAt(live)
    if (expiresAt !== null && expiresAt > this.now()) {
      live.resumeRead = { before: usage.used, lastRequestAt: cache.lastRequestAt, expiresAt }
    }
  }

  /**
   * The first request after a resume within the cache's lifetime: one that read under half the
   * context the session had is a miss, and two in a row on a version put it in fallback.
   */
  private checkResumeRead(live: Live, cache: RequestCache | undefined): void {
    const check = live.resumeRead
    live.resumeRead = null
    const idle = this.deps.idleRelease
    const version = live.harnessVersion
    if (!check || !cache || !idle || version === null) return
    const now = this.now()
    if (now >= check.expiresAt) return
    const missed = missedCache({ before: check.before, ...cache })
    this.deps.diagnostics.event(
      live.record.agentId,
      missed ? 'cache missed after resume' : 'cache read after resume',
      `${live.id}: Claude Code ${version}, ${Math.round((now - check.lastRequestAt) / 1000)} s ` +
        `after the last request, read ${cache.read} and wrote ${cache.written} tokens of ` +
        `${check.before} before`,
    )
    if (!idle.guard.resumed(version, missed)) return
    this.deps.diagnostics.log(
      'warn',
      `Claude Code ${version} lost the prompt cache on two resumes in a row: its idle sessions ` +
        'keep their agent until the cache expires',
    )
    idle.notify()
  }

  /** Stores the session's thread, closes its agent's session and its subagents, and drops it. */
  private release(live: Live, why: string): void {
    if (this.releasing.has(live.id)) return
    const cleanIdle = this.holdReason(live) === null
    live.releaseAfterIdle = null
    if (harnessOf(live.record.agentId) === 'claude-code' && why !== ACCOUNT_CHANGED_REASON) {
      this.idleReleased.add(live.id)
    }
    if (cleanIdle) {
      this.cleanIdleReleased.add(live.id)
    }
    const reason = why === 'unused' && live.typed ? 'typed, nothing sent' : why
    this.deps.diagnostics.event(live.record.agentId, 'session released', `${live.id}: ${reason}`)
    const run = this.closeAll([...this.descendants(live.id, 'subagent'), live.record], true)
      .catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `Could not release session ${live.id}: ${(error as Error).message}`,
        )
      })
      .finally(() => this.releasing.delete(live.id))
    this.releasing.set(live.id, run)
  }

  // Sessions that come back from their stored threads: live without their agent, in `closed`,
  // until a turn or a setting needs it.

  /** The live session, brought back from its stored thread when it is not live. */
  private async revive(sessionId: string): Promise<Live> {
    // A session being let go or closed comes back once teardown finishes.
    while (this.releasing.has(sessionId) || this.closing.has(sessionId)) {
      await this.releasing.get(sessionId)
      await this.closing.get(sessionId)
    }
    const live = this.live.get(sessionId)
    if (live) return live
    let reviving = this.reviving.get(sessionId)
    if (!reviving) {
      reviving = this.runRevive(sessionId)
        .then((revived) => {
          this.refreshRelease(revived)
          return revived
        })
        .finally(() => this.reviving.delete(sessionId))
      this.reviving.set(sessionId, reviving)
    }
    return reviving
  }

  /**
   * Its subagents come back with it, so an update the agent sends about one adds to the thread it
   * has rather than starting it again.
   */
  private async runRevive(sessionId: string): Promise<Live> {
    const rootRecord = this.recordOf(sessionId)
    // agy 历史子代理改为按需单条恢复/只读分页，恢复父会话时不再把几百个历史子代理全部读入宿主内存。
    const tree =
      harnessOf(rootRecord.agentId) === 'antigravity'
        ? [rootRecord]
        : [rootRecord, ...this.descendants(sessionId, 'subagent')]
    const threads = await Promise.all(
      tree.map((record) => (this.live.has(record.id) ? null : this.readThread(record))),
    )
    const existing = this.live.get(sessionId)
    if (existing) return existing
    const record = this.recordOf(sessionId)
    const stored = threads[0]
    if (
      !stored ||
      isEmptyStoredThread(record, stored.entries.length, 0, null, stored.setAside.length)
    ) {
      // Keep a removed agent's uncached session closed so operations such as switching agents can
      // still take over instead of failing in an unrecoverable replay.
      if (!this.deps.agents.has(record.agentId)) {
        return this.makeLive(record, true, 'closed')
      }
      // Nothing stored, an empty cached replay, or nothing readable: replay from the agent.
      const live = this.makeLive(record, true, 'starting')
      if (stored && stored.session.config.length > 0) {
        live.thread.session.config = this.deps.agents.restoreConfig(
          record.agentId,
          stored.session.config,
          record,
        )
      }
      await this.runOpening(live)
      return live
    }
    const outside = await this.outsideState(record)
    tree.forEach((item, i) => {
      const stored = threads[i]
      if (stored && !this.live.has(item.id) && this.records.has(item.id)) {
        this.fill(this.makeLive(item, true, 'closed'), stored)
      }
    })
    const live = this.live.get(sessionId)!
    if (outside === 'held') {
      this.update(live, { heldOutside: true })
    } else if (outside === 'written') {
      // The stored thread lacks what the outside program wrote: the agent's history replaces it.
      await this.runOpening(live)
    }
    return live
  }

  /** Whether a program outside Kettu may share the session: a user's Claude Code session. */
  private sharedOutside(record: SessionRecord): boolean {
    return (
      this.deps.outside !== undefined &&
      harnessOf(record.agentId) === 'claude-code' &&
      record.origin === 'user' &&
      record.acpSessionId !== '' &&
      this.deps.agents.has(record.agentId)
    )
  }

  /** Whether a program outside Kettu has the session open, such as a terminal. */
  private async heldBy(record: SessionRecord): Promise<boolean> {
    if (!this.sharedOutside(record)) return false
    const holder = await this.deps
      .outside!.holder(record.agentId, record.acpSessionId, record.configDir ?? null)
      .catch(() => null)
    return holder !== null
  }

  /** Whether a program outside Kettu wrote to the session since its thread last took that. */
  private async writtenOutside(record: SessionRecord): Promise<boolean> {
    if (!this.sharedOutside(record)) return false
    const tail = await this.deps
      .outside!.tail(record.agentId, workDir(record), record.acpSessionId, record.configDir ?? null)
      .catch(() => null)
    return tail?.outside === true && tail.uuid !== record.outsideTail
  }

  /**
   * Where a Claude Code session stands against a program outside Kettu: `held` while one has it
   * open, `written` once one wrote what the stored thread lacks, else `current`. A held session is
   * not read, since its writer is not done.
   */
  private async outsideState(record: SessionRecord): Promise<'held' | 'written' | 'current'> {
    if (await this.heldBy(record)) return 'held'
    return (await this.writtenOutside(record)) ? 'written' : 'current'
  }

  /** Keeps the last message an outside program wrote that the thread now holds, after a replay. */
  private async noteOutsideTail(record: SessionRecord): Promise<void> {
    if (!this.deps.outside || harnessOf(record.agentId) !== 'claude-code') return
    const tail = await this.deps.outside
      .tail(record.agentId, workDir(record), record.acpSessionId, record.configDir ?? null)
      .catch(() => null)
    if (!tail?.outside || tail.uuid === record.outsideTail) return
    record.outsideTail = tail.uuid
    this.saveIndex()
  }

  /** Puts a stored thread, settled, into a session that just went live. */
  private fill(live: Live, stored: StoredThread): void {
    const order: string[] = []
    const byId: Record<string, ThreadEntry> = {}
    let { entries } = stored
    let aside = stored.setAside
    const rewound = live.record.rewound
    const cutAt = rewound ? entries.findIndex(({ entry }) => entry.id === rewound.entryId) : -1
    if (cutAt >= 0) {
      // The cut was not stored before the host stopped, so it is made again.
      aside = [...entries.slice(cutAt), ...aside].sort((a, b) => a.pos - b.pos)
      entries = entries.slice(0, cutAt)
      live.cutAt = aside[0]!.pos
      live.setAsideDirty = true
    }
    const split = splitLinks(entries.map((item) => item.entry))
    if (split) {
      // New entries between stored ones: the thread is stored again whole, numbered afresh.
      entries = split.map((entry, pos) => ({ pos, entry }))
      aside = aside.map(({ entry }, i) => ({ pos: entries.length + i, entry }))
      live.rewrite = true
    }
    if (rewound) live.setAside = aside
    // Left by an edit whose next message went before they were dropped.
    else if (aside.length > 0) live.setAsideDirty = true
    for (const { pos, entry } of aside) {
      live.nextPos = Math.max(live.nextPos, pos + 1)
      live.counter = Math.max(live.counter, idNumber(entry.id))
    }
    for (const { pos, entry } of entries) {
      const shown = settled(entry)
      if (shown !== entry) live.dirty.add(entry.id)
      order.push(entry.id)
      byId[entry.id] = shown
      live.positions.set(entry.id, pos)
      live.nextPos = Math.max(live.nextPos, pos + 1)
      live.counter = Math.max(live.counter, idNumber(entry.id))
    }
    const { config, commands, usage, context, sideChat, speed, lastRequest } = stored.session
    live.thread = {
      session: {
        ...live.thread.session,
        config: this.deps.agents.restoreConfig(live.record.agentId, config, live.record),
        commands,
        usage,
        ...storedContext(context),
        ...storedSide(live.thread.session, sideChat),
        ...storedMetrics(speed, lastRequest),
      },
      order,
      byId,
    }
    live.lastCompletedRequest = lastRequest
    this.scheduleCheckpoint(live)
  }

  /**
   * Attaches a session that came back from its stored thread to its agent, shared by every caller
   * until it settles. The session keeps its status; the caller sets the next one.
   */
  private connect(
    live: Live,
    targetMode?: string,
    options?: { recoverMissingHistory?: boolean },
  ): Promise<AgentConnection> {
    if (live.connection) return Promise.resolve(live.connection)
    live.attaching ??= (async () => {
      if (live.detaching) await live.detaching.catch(() => {})
      return this.attachStored(live, targetMode, options)
    })().finally(() => {
      live.attaching = null
      // A turn that ended while it attached, cancelled or held back, armed no release.
      this.refreshRelease(live)
    })
    return live.attaching
  }

  /**
   * `session/resume`, or a `session/load` whose replay is set aside for an agent without it. Then
   * the session's own values go out again, since not every agent opens a session at the values it
   * had, and only then does the session take its connection, so nothing else reaches the agent
   * first: a prompt waits for them, and a cancel ends a turn that was never sent.
   */
  private async attachStored(
    live: Live,
    targetMode?: string,
    options?: { recoverMissingHistory?: boolean },
  ): Promise<AgentConnection> {
    const { record } = live
    const own = live.thread.session.config
    const runtime = await this.deps.agents.ensureReady(record.agentId)
    const caps = runtime.init.capabilities
    const { connection } = runtime
    // A takeover's agent opens its own session at the values chosen for it, not the session's.
    const carry = record.carry
    const takeover = isTakeoverCarry(carry)
    // 若已关闭的会话原本或即将处于完全访问模式，恢复时直接带上启动参数，避免先普通启动再二次重启。
    const resumeMode =
      !takeover && targetMode !== undefined ? targetMode : this.savedModeOf(live, own)
    const resumeFullAccess =
      !takeover &&
      !live.startedMode &&
      live.routineMode === null &&
      live.routineScope === null &&
      typeof resumeMode === 'string' &&
      isFullAccessMode(resumeMode)
    // A released session is marked closed on the connection; what the agent sends before the
    // session attaches waits for it instead of being dropped.
    if (record.acpSessionId !== '') connection.reopen(record.acpSessionId)
    await this.refuseHeld(record.agentId, record.acpSessionId, record.configDir ?? null)
    let config: ConfigOption[]
    let version: string | undefined
    let resumed = false
    const afterCleanIdleRelease = this.cleanIdleReleased.delete(live.id)
    if (record.acpSessionId === '') {
      // An agent taking the session over that never had it.
      config = await this.renew(
        live,
        connection,
        await this.attachOptions(live.id, record, runtime),
      )
      this.deps.options?.started(
        record.agentId,
        config,
        pathKey(record.projectPath, this.deps.platform),
      )
      if (config.length > 0) {
        void this.deps.agents.noteOptionsObserved?.(record.agentId, record.projectPath)
      }
    } else if (caps.resumeSession) {
      let attach = await this.attachOptions(live.id, record, runtime)
      if (resumeFullAccess) attach = { ...attach, fullAccess: true }
      if (afterCleanIdleRelease) attach = { ...attach, afterCleanIdleRelease: true }
      try {
        const setup = await connection.resumeSession(
          record.acpSessionId,
          await this.cwdOf(live),
          attach,
        )
        config = setup.config
        version = setup.harnessVersion
        resumed = !takeover
      } catch (error) {
        if (carry) {
          // The session it had is gone, so it starts over with the whole conversation.
          carry.fromTurn = 1
          config = await this.renew(live, connection, attach)
          if (takeover) {
            this.deps.options?.started(
              record.agentId,
              config,
              pathKey(record.projectPath, this.deps.platform),
            )
            if (config.length > 0) {
              void this.deps.agents.noteOptionsObserved?.(record.agentId, record.projectPath)
            }
          }
        } else if (error instanceof AgentRequestError && unknownSession(error)) {
          const checked = this.otherConfig(live, error)
          if (checked !== error) throw checked
          const unanswered = this.neverAnswered(live, error)
          if (!unanswered && options?.recoverMissingHistory === false) throw error
          config = await this.renew(live, connection, attach)
          if (!unanswered) {
            // The agent no longer has this session's transcript in the same config folder (for
            // example, a turn hung and was stopped before Claude Code flushed its history). Renew
            // and carry Kettu's locally stored conversation into the next prompt instead of
            // stranding the session.
            record.carry = { entryId: RECOVERED_CARRY_ID, fromTurn: 1 }
            this.save(live)
            this.deps.diagnostics.log(
              'warn',
              `Session ${live.id} (${record.agentId}): history missing on resume; renewed with carried context`,
            )
          }
        } else {
          throw error
        }
      }
    } else if (caps.loadSession) {
      let attach = await this.attachOptions(live.id, record, runtime)
      if (resumeFullAccess) attach = { ...attach, fullAccess: true }
      if (afterCleanIdleRelease) attach = { ...attach, afterCleanIdleRelease: true }
      try {
        config = (await this.loadQuietly(live, connection, attach)).config
        resumed = !takeover
      } catch (error) {
        throw this.otherConfig(live, error)
      }
    } else {
      throw new HostError(
        'agent_unavailable',
        t('session.cannotLoad', { agent: this.deps.agents.name(record.agentId) }),
      )
    }
    const gone = (): boolean => live.closing || this.live.get(live.id) !== live
    const restored = await this.restoreAttachedConfig(live, connection, own, config, {
      takeover,
      carry,
      resumed,
      targetMode,
      gone,
    })
    config = restored.config
    const wanted = restored.wanted
    if (gone()) {
      await this.closeUnseen(live, runtime)
      throw new HostError('busy', t('session.openFirst'))
    }
    if (connection.isClosed) throw new AgentRequestError('closed', 'The agent connection closed')
    this.attach(live, connection)
    this.attachedOn(live, version, resumed)
    this.checkRewind(live, connection)
    this.opened(live, config)
    await this.takeOutside(live, connection)
    for (const child of this.descendants(live.id, 'subagent')) {
      const childLive = this.live.get(child.id)
      if (!childLive) continue
      this.attach(childLive, connection)
      if (childLive.thread.session.status === 'closed') {
        const info = childLive.thread.session.subagent
        this.update(childLive, {
          status: 'ready',
          ...(info ? { subagent: { ...info, stateKnown: false } } : {}),
        })
        this.touch(childLive.id)
      }
    }
    this.deps.agents.signedIn(record.agentId)
    // The mode decides what the agent may do unasked, so the session must not run in another
    // one unseen.
    const modes = wanted.filter((option) => option.category === 'mode')
    if (lostValues(modes, config).length > 0) this.modeLost(live, lostValues(wanted, config))
    return connection
  }

  /**
   * A session attached in another mode than its own: the thread says so, and a prompt that waited
   * for the attach is not sent. It goes back to the front of the queue, paused, so the user can
   * check the settings and resume it, and the session shows the error until its next turn.
   */
  private modeLost(live: Live, lost: LostValue[]): void {
    const turn = live.turn?.ended === false ? live.turn : null
    const notice = lostValuesNotice(lost, { subject: 'session', held: turn !== null })
    if (!notice) return
    this.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.nextId(live),
          ...notice,
          after: agentEntryBefore(live.thread),
        },
      },
    ])
    if (!turn) return
    this.finishTurn(live, turn, null)
    const now = this.now()
    const item: QueuedPrompt = {
      id: randomUUID(),
      content: turn.content,
      at: now,
      ...originOf(turn.entryId === null ? undefined : live.thread.byId[turn.entryId]),
    }
    this.update(live, {
      status: 'ready',
      turnStartedAt: null,
      turnStartUsed: null,
      updatedAt: now,
      error: { message: notice.title },
      queue: [item, ...live.thread.session.queue],
      queuePaused: true,
    })
    this.persist(live)
    this.touch(live.id)
    this.deps.events.attention(live.id, 'error', this.titleOf(live), notice.title)
    this.checkpoint(live)
  }

  /**
   * A session closed or deleted while it attached or started, before it took its connection: the
   * agent's session closes rather than stay open unseen, unless the session went live again
   * meanwhile and its own attach holds that session now.
   */
  private async closeUnseen(live: Live, runtime: AgentRuntime): Promise<void> {
    const next = this.live.get(live.id)
    if (next && next !== live && (next.attaching || next.connection)) return
    // Its token was made for this attach, which may have outlived the session's going.
    if (next !== live) this.deps.mcp?.detached(live.id)
    const { connection } = runtime
    const { acpSessionId } = live.record
    connection.unregister(acpSessionId)
    if (runtime.init.capabilities.closeSession && !connection.isClosed) {
      await connection.closeSession(acpSessionId).catch(() => {})
    }
  }

  /**
   * The options a takeover's agent starts with, as a new session's would: its start mode, its
   * remembered values, then what was chosen with the switch.
   */
  private takeoverValues(
    agentId: AgentId,
    config: readonly ConfigOption[],
    carry: PendingCarry,
  ): ConfigOption[] {
    const values = {
      ...this.deps.options?.rememberedOf(agentId),
      ...this.startModeOf(agentId),
      ...carry.values,
    }
    return config.flatMap((option): ConfigOption[] => {
      const value = values[option.id]
      return value !== undefined && isValueOf(option, value) ? [{ ...option, value }] : [option]
    })
  }

  /** Returns the session's saved permission mode from `own` config or `record.config`. */
  private savedModeOf(live: Live, own: readonly ConfigOption[]): string | undefined {
    const mode = own.find((option) => option.category === 'mode')?.value
    if (typeof mode === 'string') return mode
    const saved = live.record.config
    if (!saved) return undefined
    const knownId = modeOptionId(live.record.agentId)
    if (knownId !== null && typeof saved[knownId] === 'string') return saved[knownId]
    if (typeof saved[SYNTHETIC_MODE_ID] === 'string') return saved[SYNTHETIC_MODE_ID]
    const cached = this.deps.options?.get(live.record.agentId)?.config ?? []
    const cachedMode = cached.find((option) => option.category === 'mode')
    const cachedValue = cachedMode ? saved[cachedMode.id] : undefined
    if (typeof cachedValue === 'string') return cachedValue
    return undefined
  }

  /**
   * Restores saved (or takeover) config values onto a freshly resumed, loaded, or renewed agent
   * session, falling back to `record.config` when the stored thread had no real config options.
   */
  private async restoreAttachedConfig(
    live: Live,
    connection: AgentConnection,
    own: ConfigOption[],
    initialConfig: ConfigOption[],
    options: {
      takeover: boolean
      carry: PendingCarry | undefined
      resumed: boolean
      targetMode?: string
      gone: () => boolean
    },
  ): Promise<{ config: ConfigOption[]; wanted: ConfigOption[] }> {
    const { record } = live
    const { takeover, carry, resumed, targetMode, gone } = options
    let config = initialConfig
    const effectiveOwn =
      isSyntheticOnlyConfig(own) && record.config && Object.keys(record.config).length > 0
        ? []
        : own
    const desiredOwn =
      !takeover && targetMode !== undefined
        ? effectiveOwn.map((option) =>
            option.category === 'mode' && option.type === 'select' && isValueOf(option, targetMode)
              ? { ...option, value: targetMode }
              : option,
          )
        : effectiveOwn
    const baseWanted = takeover
      ? this.takeoverValues(record.agentId, config, carry!)
      : carryMode(desiredOwn, config)
    const isAgyResumed = resumed && !takeover && harnessOf(record.agentId) === 'antigravity'
    const attemptedOmitted = new Set<string>()
    if (isAgyResumed) {
      const missingNonMode = restoreOrder(
        desiredOwn.filter(
          (option) =>
            option.category !== 'mode' && !config.some((candidate) => candidate.id === option.id),
        ),
      )
      if (missingNonMode.length > 0) {
        this.deps.diagnostics.log(
          'warn',
          `Session ${live.id} (${record.agentId}): session/resume omitted config options (${missingNonMode.map((o) => o.id).join(', ')}); attempting restore`,
        )
        if (typeof connection.setConfigOption === 'function') {
          for (const option of missingNonMode) {
            if (gone() || connection.isClosed) break
            if (config.some((candidate) => candidate.id === option.id)) continue
            attemptedOmitted.add(option.id)
            try {
              const updated = await connection.setConfigOption(
                record.acpSessionId,
                option.id,
                option.value,
              )
              config = mergePreservedConfig(config, updated)
            } catch (error) {
              this.deps.diagnostics.log(
                'warn',
                `Session ${live.id} (${record.agentId}): could not restore omitted ${option.id}: ${agentError(error).message}`,
              )
            }
          }
        }
      }
    }
    const useRecordFallback = !takeover && effectiveOwn.length === 0 && record.config !== undefined
    const values: Record<string, string | boolean> = useRecordFallback
      ? {}
      : agentValues(baseWanted)
    if (useRecordFallback && record.config) {
      const offeredModes = config.filter((option) => option.category === 'mode')
      const singleOfferedMode = offeredModes.length === 1 ? offeredModes[0] : undefined
      for (const [id, rawValue] of Object.entries(record.config)) {
        if (
          !config.some((option) => option.id === id) &&
          singleOfferedMode &&
          (id === SYNTHETIC_MODE_ID || id === modeOptionId(record.agentId)) &&
          isValueOf(singleOfferedMode, rawValue)
        ) {
          values[singleOfferedMode.id] = rawValue
        } else {
          values[id] = rawValue
        }
      }
      if (targetMode !== undefined) {
        const modeOption = config.find(
          (option) =>
            option.category === 'mode' && option.type === 'select' && isValueOf(option, targetMode),
        )
        if (modeOption) values[modeOption.id] = targetMode
      }
    }
    for (const id of attemptedOmitted) {
      if (!config.some((candidate) => candidate.id === id)) delete values[id]
    }
    if (Object.keys(values).length > 0) {
      config = await this.applyStartOptions(live, connection, values, {
        restore: !takeover,
        from: config,
        stop: () => gone() || connection.isClosed,
        resend: resumed ? resentOnResume(record.agentId, values) : undefined,
      })
    }
    if (isAgyResumed) {
      // Preserve previously known non-mode options (such as model and thought_level) if upstream
      // still omits them, while keeping mode loss detection intact.
      const preservedBase = desiredOwn.filter(
        (option) =>
          option.category !== 'mode' || config.some((candidate) => candidate.id === option.id),
      )
      if (preservedBase.some((option) => !config.some((candidate) => candidate.id === option.id))) {
        config = mergePreservedConfig(preservedBase, config)
      }
    }
    let wanted = baseWanted
    if (useRecordFallback) {
      const cached = this.deps.options?.get(record.agentId)?.config ?? []
      const extra: ConfigOption[] = []
      for (const [id, value] of Object.entries(values)) {
        const resolved =
          resolveStartOption(config, id, value, { carryThoughtLevel: false }) ??
          resolveStartOption(initialConfig, id, value, { carryThoughtLevel: false }) ??
          resolveStartOption(cached, id, value, { carryThoughtLevel: false })
        if (resolved && !extra.some((option) => option.id === resolved.option.id)) {
          extra.push({ ...resolved.option, value: resolved.value })
        }
      }
      wanted = extra
    }
    return { config, wanted }
  }

  /** A loaded or resumed session's options, which New session also learns from. */
  private opened(live: Live, config: ConfigOption[]): void {
    const { agentId } = live.record
    live.refreshedModels.clear()
    this.update(live, { config })
    if (live.saved) this.persist(live)
    this.deps.options?.opened(agentId, config)
  }

  /** Attaches a closed session for something only its agent can do, such as a setting or a fork. */
  private async attachClosed(
    live: Live,
    targetMode?: string,
    options?: { recoverMissingHistory?: boolean },
  ): Promise<AgentConnection> {
    const connection = await this.connect(live, targetMode, options)
    if (live.thread.session.status === 'closed') {
      this.update(live, { status: 'ready' })
      this.touch(live.id)
    }
    return connection
  }

  /**
   * Claude Code and Codex keep no history for a session nothing was sent to, so they cannot resume
   * one: an agent that never answered loses nothing when the session starts over.
   */
  private neverAnswered(live: Live, error: unknown): boolean {
    if (!(error instanceof AgentRequestError) || !unknownSession(error)) return false
    const answered = (entry: ThreadEntry | undefined): boolean =>
      entry !== undefined &&
      (entry.kind === 'agent' ||
        entry.kind === 'thought' ||
        entry.kind === 'tool' ||
        (entry.kind === 'turn_end' && entry.stopReason !== 'cancelled'))
    return (
      !live.thread.order.some((id) => answered(live.thread.byId[id])) &&
      !(live.setAside ?? []).some(({ entry }) => answered(entry))
    )
  }

  /**
   * An agent that does not have the session, while it runs with another configuration folder
   * than the session was started with, likely keeps it in that folder: the error names it.
   */
  private otherConfig(live: Live, error: unknown): unknown {
    if (!(error instanceof AgentRequestError) || !unknownSession(error)) return error
    const { agentId, configDir } = live.record
    const running = this.deps.agents.runningConfig(agentId)
    const started = configDir ?? this.deps.agents.environmentConfig(agentId)
    if (!running || !started || samePath(started, running.folder, this.deps.platform)) return error
    return new HostError('agent_error', t('session.otherConfigFolder', { path: started }), {
      code: error.code,
    })
  }

  /** Notes that the agent's new session got Kettu's guide and memory in its system prompt. */
  private noteSystemPrompt(record: SessionRecord, attach: SessionOptions, sessionId: string): void {
    if (attach.systemPromptAppend) record.systemPromptSentTo = sessionId
    if (
      harnessOf(record.agentId) === 'antigravity' &&
      record.origin !== 'subagent' &&
      attach.agySuggestRoute !== undefined
    ) {
      record.suggestRoute = attach.agySuggestRoute
    }
  }

  /** Notes the configuration folder picked for the agent a session was just made in. */
  private stampConfig(record: SessionRecord): void {
    const chosen = this.deps.agents.runningConfig(record.agentId)?.chosen ?? null
    if (chosen) record.configDir = chosen
    else delete record.configDir
  }

  /** `session/new` in place of a session the agent does not have; the thread stays as it is. */
  private async renew(
    live: Live,
    connection: AgentConnection,
    attach: SessionOptions,
  ): Promise<ConfigOption[]> {
    const setup = await connection.newSession(await this.cwdOf(live), attach)
    live.record.acpSessionId = setup.sessionId
    this.noteSystemPrompt(live.record, attach, setup.sessionId)
    this.stampConfig(live.record)
    live.rewrite = true
    this.update(live, { acpSessionId: setup.sessionId })
    this.save(live)
    return setup.config
  }

  /** `session/load` with its replay going nowhere, since the thread is already here. */
  private async loadQuietly(
    live: Live,
    connection: AgentConnection,
    attach: SessionOptions,
  ): Promise<{ config: ConfigOption[] }> {
    const { record } = live
    const scratch = threadFromSnapshot({ session: live.thread.session, entries: [], seq: 0 })
    let counter = 0
    const quiet: SessionTarget = {
      context: () => ({
        thread: scratch,
        replaying: true,
        cancelling: false,
        scope: newTurnScope(),
        now: this.now(),
        nextId: () => `q:${++counter}`,
        sessionIdFor: () => null,
      }),
      apply: () => {},
      requestPermission: () => Promise.resolve('cancelled'),
      send: () => {},
      startMode: () => null,
    }
    connection.register(record.acpSessionId, quiet)
    try {
      return await connection.loadSession(record.acpSessionId, workDir(record), attach)
    } finally {
      connection.unregister(record.acpSessionId, quiet)
      // Updates after the replay wait for the session, which attaches once its values are set.
      connection.reopen(record.acpSessionId)
    }
  }

  contextEstimates(sessionId: string): Promise<ContextEstimates | null> {
    const live = this.live.get(sessionId)
    const connection = live?.connection
    if (!live || !connection?.readContextEstimates || !this.contextCurrent(live)) {
      return Promise.resolve(null)
    }
    const running = this.contextEstimateRuns.get(live)
    if (running) return running
    const { acpSessionId } = live.record
    const read = connection
      .readContextEstimates(acpSessionId, workDir(live.record))
      .then((estimates) =>
        this.contextCurrent(live) &&
        live.connection === connection &&
        live.record.acpSessionId === acpSessionId
          ? estimates
          : null,
      )
      .catch((error: unknown) => {
        throw agentError(error)
      })
      .finally(() => this.contextEstimateRuns.delete(live))
    this.contextEstimateRuns.set(live, read)
    return read
  }

  // Prompt turns.

  private titleOf(live: Live): string {
    return botSessionTitle(
      live.record.bot,
      live.record.customTitle ??
        live.thread.session.title ??
        this.deps.agents.name(live.record.agentId),
    )
  }

  /**
   * What fills the session's context, from the agent's connection when it reads it, else from the
   * agent's `/context` report. That runs in a fork, deleted afterwards, so the session's own thread
   * and history stay as they were. Null for an agent without either. A session whose turn runs is
   * read when its connection answers directly, and a report waits for the turn to end. A session
   * no turn runs in is read without attaching it: the fork starts from its transcript on disk, and
   * the agent's idle stop ends it again.
   */
  context(sessionId: string, force = false): Promise<ContextBreakdown | null> {
    const running = this.contextRuns.get(sessionId)
    if (running) return running
    const live = this.live.get(sessionId)
    const report = live?.thread.session.context
    if (
      live &&
      !force &&
      report?.breakdown &&
      !report.error &&
      !live.contextDirty &&
      this.now() - live.contextReadAt < this.timings.contextRefreshMs
    ) {
      return Promise.resolve(report.breakdown)
    }
    if (live) {
      if (live.contextTimer) clearTimeout(live.contextTimer)
      live.contextTimer = null
      live.contextDirty = false
      live.contextOwed = false
      live.contextReadAt = this.now()
    }
    const run = this.readContext(sessionId)
      .catch((error: unknown) => {
        if (live && this.contextCurrent(live)) {
          live.contextFailures++
          const previous = live.thread.session.context
          this.update(live, {
            context: {
              key: previous?.key ?? '',
              breakdown: previous?.breakdown ?? null,
              loading: false,
              error: error instanceof Error ? error.message : String(error),
            },
          })
        }
        throw error
      })
      .finally(() => {
        if (this.contextRuns.get(sessionId) === run) this.contextRuns.delete(sessionId)
        if (live && this.contextCurrent(live)) {
          const active = this.contextActive(live)
          const retry = live.contextFailures > 0 && live.contextFailures <= 3
          if (this.contextWanted(live) && (live.contextDirty || active || retry)) {
            const delay = live.contextDirty
              ? this.timings.contextDebounceMs
              : this.timings.contextRefreshMs * Math.min(8, 2 ** live.contextFailures)
            this.scheduleContext(live, delay)
          }
          this.refreshRelease(live)
        }
      })
    this.contextRuns.set(sessionId, run)
    return run
  }

  private async readContext(sessionId: string): Promise<ContextBreakdown | null> {
    const live = this.live.get(sessionId)
    const record = live?.record ?? this.recordOf(sessionId)
    if (!this.deps.agents.hasContext(record.agentId) || record.origin === 'subagent') return null
    const status = live?.thread.session.status ?? 'closed'
    // A starting session has no query to read yet. A running one can be read when its connection
    // answers directly, as Claude Code's does; a report in a fork waits for the turn to end.
    if (status === 'starting') throw busyError(status)
    const revision = live?.contextRevision
    const usageVersionAtStart = live?.usageVersion
    if (live && this.contextCurrent(live)) {
      const previous = live.thread.session.context
      this.update(live, {
        context: {
          key: previous?.key ?? '',
          breakdown: previous?.breakdown ?? null,
          loading: true,
          error: previous?.error ?? null,
        },
      })
    }
    const runtime = await this.deps.agents.ensureReady(record.agentId)
    if (live && !this.contextCurrent(live)) return null
    const { connection } = runtime
    const running = status === 'running' || status === 'awaiting_permission'
    if (running && !connection.readContext) throw busyError(status)
    let breakdown: ContextBreakdown | null
    if (connection.readContext) {
      try {
        // A query opened to read gets what an attach hands the agent, so that what Kettu adds,
        // its MCP servers above all, counts as the next turn sends it.
        const options = await this.attachOptions(sessionId, record, runtime)
        breakdown = await connection.readContext(record.acpSessionId, workDir(record), options)
      } catch (error) {
        throw agentError(error)
      } finally {
        if (!this.live.has(sessionId)) this.deps.mcp?.detached(sessionId)
      }
    } else {
      const agent = this.deps.agents.name(record.agentId)
      if (!runtime.init.capabilities.forkSession) {
        throw new HostError('agent_unavailable', t('session.cannotFork', { agent }))
      }
      const log = (message: string): void => this.deps.diagnostics.log('warn', message)
      let messages: string[]
      try {
        messages = await runReport(
          runtime,
          async () =>
            (
              await connection.forkSession(record.acpSessionId, workDir(record), {
                hidden: 'context',
              })
            ).sessionId,
          CONTEXT_REPORT,
          log,
        )
      } catch (error) {
        throw agentError(error)
      }
      const now = this.now()
      breakdown =
        messages
          .map((text) => parseContextReport(text, now))
          .findLast((report) => report !== null) ?? null
      if (!breakdown) {
        log(`${agent}: /context gave no report Kettu can read`)
        throw new HostError(
          'agent_error',
          t('agent.unreadableReport', { agent, command: CONTEXT_REPORT.command }),
        )
      }
    }
    if (breakdown) {
      this.applyContextUsage(live, breakdown, revision, usageVersionAtStart)
    } else if (live && this.contextCurrent(live)) {
      const previous = live.thread.session.context
      this.update(live, {
        context: {
          key: previous?.key ?? '',
          breakdown: previous?.breakdown ?? null,
          loading: false,
          error: null,
        },
      })
    }
    return breakdown
  }

  private assertRegistered(sessionId: string): void {
    const { agentId } = this.recordOf(sessionId)
    if (!this.deps.agents.has(agentId)) throw new HostError('agent_unavailable', t('agent.removed'))
    this.deps.agents.assertEnabled(agentId)
  }

  /**
   * Keeps the session's usage in step with a breakdown: some connections report the context only
   * in the breakdown, and a running turn updates it before the agent's next usage event arrives.
   */
  private applyContextUsage(
    live: Live | undefined,
    breakdown: ContextBreakdown,
    revision?: number,
    usageVersionAtStart?: number,
  ): void {
    if (!live || breakdown.size <= 0 || !this.contextCurrent(live)) return
    live.contextFailures = 0
    if (revision !== undefined && live.contextRevision !== revision) {
      // Remember the pre-step snapshot without advancing contextUsageVersion so later un-flushed reads stay flagged stale.
      live.lastBreakdown = breakdown
      const current = live.thread.session.context
      if (current?.loading) this.update(live, { context: { ...current, loading: false } })
      return
    }
    const usage = live.thread.session.usage
    const previousBreakdown = live.lastBreakdown ?? live.thread.session.context?.breakdown ?? null
    const unchangedSnapshot =
      previousBreakdown !== null && sameContextBreakdown(previousBreakdown, breakdown)
    const staleAgainstAgentUsage = unchangedSnapshot && live.usageVersion > live.contextUsageVersion
    if (staleAgainstAgentUsage) {
      const current = live.thread.session.context
      if (current?.loading) this.update(live, { context: { ...current, loading: false } })
      return
    }
    live.contextUsageVersion = usageVersionAtStart ?? live.usageVersion
    live.lastBreakdown = breakdown
    const changes: Partial<SessionView> = {
      context: {
        key: `${breakdown.used}/${breakdown.size}`,
        breakdown,
        loading: false,
        error: null,
      },
    }
    // Never overwrite a newer agent usage event with an unchanged pre-step disk breakdown.
    if (!usage || usage.pending || usage.used !== breakdown.used || usage.size !== breakdown.size) {
      changes.usage = {
        used: breakdown.used,
        size: breakdown.size,
        cost: usage?.cost ?? null,
        tokens: usage?.tokens ?? null,
        ...(usage?.cache ? { cache: usage.cache } : {}),
      }
    }
    this.update(live, changes)
  }

  /** Sends a prompt; a session that is not attached attaches to its agent as the turn starts. */
  async prompt(
    sessionId: string,
    content: UserContent[],
    portId?: string,
    device?: FromDevice,
    language?: string,
  ): Promise<void> {
    this.assertRegistered(sessionId)
    if (this.recordOf(sessionId).origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.noPrompt'))
    }
    this.refuseIfCannotSend(sessionId)
    this.reportsSent.delete(sessionId)
    const revived = await this.revive(sessionId)
    const { live, content: hydrated } = await this.withCommand(revived, this.hydrate(content))
    if (!canSend(live.thread.session.status) || this.waitsForWorktree(live)) {
      throw busyError(live.thread.session.status)
    }
    this.sendPrompt(
      live,
      hydrated,
      undefined,
      portId,
      device,
      undefined,
      undefined,
      undefined,
      language,
    )
  }

  /**
   * A text that starts with one of Kettu's commands, as the message it expands to, with what it
   * names that the agent is not handed anyway in `fresh`; any other content as it is. Throws when
   * the command cannot go. `own` is what the agent calls its own commands, whose names it takes
   * as typed; `record` holds what an earlier command added, so it is not added twice.
   */
  private async commandContent(
    agentId: AgentId,
    record: Pick<SessionRecord, 'commandTools'> | null,
    own: readonly SlashCommand[],
    content: UserContent[],
  ): Promise<{ content: UserContent[]; fresh: CommandNeeds | null; run: CommandRun | null }> {
    const first = content[0]
    const commands = this.deps.commands
    if (!commands || first?.type !== 'text' || !first.text.startsWith('/')) {
      return { content, fresh: null, run: null }
    }
    const found = await commands.expand(
      first.text,
      new Set(own.filter((command) => !command.source).map((command) => command.name)),
    )
    if (!found) return { content, fresh: null, run: null }
    const extra = commands.extra(agentId, found.needs)
    const kept = record?.commandTools
    const fresh = {
      skills: extra.skills.filter((name) => !kept?.skills.includes(name)),
      mcp: extra.mcp.filter((name) => !kept?.mcp.includes(name)),
    }
    return {
      content: [{ ...first, command: found.run }, ...content.slice(1)],
      fresh: fresh.skills.length + fresh.mcp.length > 0 ? fresh : null,
      run: found.run,
    }
  }

  /**
   * `content` with its leading command expanded, and the session given the skills and MCP servers
   * the command names: an attached one lets its agent go and attaches it again, which only an idle
   * session can.
   */
  private async withCommand(
    live: Live,
    content: UserContent[],
  ): Promise<{ live: Live; content: UserContent[] }> {
    const found = await this.commandContent(
      live.record.agentId,
      live.record,
      live.thread.session.commands,
      content,
    )
    if (!found.fresh || !found.run) return { live, content: found.content }
    const attached = !!live.connection
    if (attached && (this.holdReason(live) !== null || !live.saved)) {
      throw new HostError('busy', t('commands.addsBusy', { command: found.run.name }))
    }
    const kept = live.record.commandTools
    live.record.commandTools = {
      skills: [...(kept?.skills ?? []), ...found.fresh.skills],
      mcp: [...(kept?.mcp ?? []), ...found.fresh.mcp],
    }
    this.saveRecord(live.id)
    const target = attached ? await this.attachAgain(live, 'a command added tools') : live
    this.noteCommandTools(target, found.run.name, found.fresh)
    return { live: target, content: found.content }
  }

  /** The thread says which skills and MCP servers a command added to the session. */
  private noteCommandTools(live: Live, command: string, added: CommandNeeds): void {
    const items = [
      ...added.skills.map((name) => t('commands.added.skill', { name })),
      ...added.mcp.map((name) => t('commands.added.mcp', { name })),
    ]
    this.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.nextId(live),
          severity: 'info',
          title: t('commands.added.title', { command }),
          description: listOf(items),
          after: agentEntryBefore(live.thread),
        },
      },
    ])
  }

  /** The role a reference names, or why the session cannot start as it. */
  private resolveRole(ref: string): Promise<FoundRole> {
    const roles = this.deps.roles
    if (!roles) throw invalidParams(t('roles.unknown', { role: ref }))
    return roles.resolve(ref)
  }

  /** The thread says which role the session started as and what the role added to it. */
  private noteRole(live: Live, title: string, added: CommandNeeds | undefined): void {
    const items = [
      ...(added?.skills ?? []).map((name) => t('commands.added.skill', { name })),
      ...(added?.mcp ?? []).map((name) => t('commands.added.mcp', { name })),
    ]
    this.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.nextId(live),
          severity: 'info',
          title: t('roles.started', { role: title }),
          ...(items.length > 0 ? { description: listOf(items) } : {}),
          after: agentEntryBefore(live.thread),
        },
      },
    ])
  }

  /** Sends a prompt; `kettu` when Kettu sends it itself, as a step's reminder. */
  private sendPrompt(
    live: Live,
    content: UserContent[],
    from?: FromSession,
    portId?: string,
    device?: FromDevice,
    approval?: true,
    kettu?: true,
    interSession?: true,
    language?: string,
  ): void {
    live.used = true
    live.userTurn =
      kettu !== true && from === undefined && approval !== true && interSession !== true
    if (live.userTurn) {
      this.deps.onUserPrompt?.(live.id)
      this.deps.options?.used(live.record.agentId, live.thread.session.config)
    }
    const now = this.now()
    const entryId = this.addPrompt(live, content, now, from, device, approval, kettu, language)
    this.startTurn(live, content, now, entryId, portId, interSession === true)
  }

  /**
   * The user started typing in the session: a Claude Code session whose agent was let go attaches
   * now, as a send would, so the message need not wait for the agent to start. Nothing is sent and
   * the session stays unused, so its agent is let go again when no message follows.
   */
  async attachEarly(sessionId: string): Promise<void> {
    const record = this.recordOf(sessionId)
    if (this.stopped || record.origin === 'subagent' || this.isArchived(record)) return
    if (harnessOf(record.agentId) !== 'claude-code') return
    // An edit waiting to be sent may carry on in another session of the agent's.
    if (record.rewound) return
    // A worktree that is not there yet, or no longer, is the send's to make or refuse.
    if (record.worktree && this.worktreeSummary(record.worktree).state !== 'ready') return
    if (!this.attachable(this.live.get(sessionId))) return
    this.assertRegistered(sessionId)
    const live = await this.revive(sessionId)
    // A send or a setting got to it first and attaches it itself.
    if (!this.attachable(live)) return
    live.typed = true
    try {
      await this.attachClosed(live)
    } catch (error) {
      throw agentError(error)
    }
  }

  /** Whether a session is let go, or live without its agent, and no attach of it runs. */
  private attachable(live: Live | undefined): boolean {
    if (!live) return true
    if (live.prepared || live.closing || live.connection || live.attaching || live.opening) {
      return false
    }
    return live.thread.session.status === 'closed'
  }

  /**
   * Hands the session to another agent between turns and sends `content` as its first turn: the
   * current agent lets its own session go, and the new one starts a session of its own, or resumes
   * the one it had, given the conversation it has not seen.
   */
  async switchAgent(
    params: {
      sessionId: string
      agentId: AgentId
      content: UserContent[]
      options?: Record<string, string | boolean>
      summarize?: boolean
      language?: string
    },
    portId?: string,
    device?: FromDevice,
  ): Promise<void> {
    const { sessionId, agentId } = params
    // Not the current agent's checks: a session whose agent was removed or turned off goes on so.
    if (this.recordOf(sessionId).origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.noPrompt'))
    }
    this.refuseIfCannotSend(sessionId)
    if (!this.deps.agents.has(agentId)) throw invalidParams(t('agent.unknown', { agent: agentId }))
    this.deps.agents.assertEnabled(agentId)
    this.reportsSent.delete(sessionId)
    const hydrated = this.hydrate(params.content)
    const live = await this.revive(sessionId)
    const { status } = live.thread.session
    if (!canSend(status) || live.turn || this.blockingWaitingCount(live) > 0)
      throw busyError(status)
    // The agent it had keeps its session cut where the edit went back to, should it come back.
    if (live.record.agentId !== agentId && live.record.rewound) {
      await this.applyRewind(live).catch((error: unknown) => {
        throw agentError(error)
      })
    }
    if (live.record.agentId !== agentId || live.record.carry) {
      await this.handOver(live, agentId, params.options ?? {}, params.summarize === true)
    }
    this.sendPrompt(
      live,
      hydrated,
      undefined,
      portId,
      device,
      undefined,
      undefined,
      undefined,
      params.language,
    )
  }

  /**
   * The session's agent becomes `agentId`: its subagents and its own session close, the thread
   * marks the takeover, and what the new agent is to be given waits for its first turn.
   */
  private async handOver(
    live: Live,
    agentId: AgentId,
    values: Record<string, string | boolean>,
    summarize: boolean,
  ): Promise<void> {
    const { record } = live
    const from = record.agentId
    await this.closeAll(this.descendants(live.id, 'subagent'), true)
    await this.letGo(live)
    delete record.carried
    delete record.noRewind
    // A takeover whose turn never went keeps its line in the thread, now for this agent.
    const pending = record.carry
    const entryId =
      pending && live.thread.byId[pending.entryId]?.kind === 'takeover'
        ? pending.entryId
        : this.nextId(live)
    const earlier: EarlierAgent[] = [...(record.earlier ?? [])]
    // An agent taken back whose turn never went is listed still, with what it saw.
    const listed = earlier.some(
      (item) => item.agentId === from && item.acpSessionId === record.acpSessionId,
    )
    if (record.acpSessionId !== '' && !listed) {
      earlier.push({
        agentId: from,
        acpSessionId: record.acpSessionId,
        ...(record.configDir ? { configDir: record.configDir } : {}),
        endedAt: entryId,
      })
    }
    // Its own session again, when it had the session before; it saw every turn up to then.
    const back = earlier.findLast((item) => item.agentId === agentId && item.acpSessionId !== '')
    let fromTurn = 1
    if (back) {
      fromTurn = turnsBefore(live.thread, back.endedAt) + 1
      record.acpSessionId = back.acpSessionId
      if (back.configDir) record.configDir = back.configDir
      else delete record.configDir
    } else {
      record.acpSessionId = ''
      delete record.configDir
    }
    record.agentId = agentId
    delete record.suggestRoute
    if (earlier.length > 0) record.earlier = earlier
    record.carry = {
      entryId,
      fromTurn,
      ...(summarize ? { summarize: true } : {}),
      ...(Object.keys(values).length > 0 ? { values } : {}),
    }
    // As a fork does: a title of its own, so one the new agent gives its session does not replace it.
    const title = record.customTitle ?? live.thread.session.title
    if (title !== null && record.customTitle === undefined) record.customTitle = title
    delete record.cache
    delete record.model
    delete record.config
    const usage = live.thread.session.usage
    const cached = this.deps.options?.get(agentId)?.config ?? []
    this.emit(live, [
      pending && live.thread.byId[entryId]?.kind === 'takeover'
        ? { op: 'entry.update', id: entryId, changes: { agentId, summarize } }
        : {
            op: 'entry.add',
            entry: {
              kind: 'takeover',
              id: entryId,
              agentId,
              turns: 0,
              omitted: 0,
              carried: '',
              ...(summarize ? { summarize: true } : {}),
              after: agentEntryBefore(live.thread),
            },
          },
    ])
    this.stopSuggesting(live.id)
    live.lastCacheSample = null
    live.compactedSinceBaseline = false
    live.contextOverflowCompactTried = false
    live.contextOverflowNoticeShown = false
    live.lastBreakdown = null
    delete live.record.cache
    this.update(live, {
      agentId,
      acpSessionId: record.acpSessionId,
      config: chosenConfig(cached, values),
      commands: [],
      // The totals stay the session's; the context is the new agent's, unknown until it reports.
      usage: usage ? { used: 0, size: 0, cost: usage.cost, tokens: usage.tokens } : null,
      context: undefined,
      // The new agent says whether it reports background tasks once it attaches.
      background: undefined,
      waitingBackground: undefined,
      // Speed is the old agent's model; the new one may not be timed at all.
      speed: undefined,
      lastRequest: undefined,
      cacheDrop: null,
      suggestion: null,
      extensionUi: null,
      // The side chat stays; the new agent answers it its own way.
      ...(live.thread.session.sideChat
        ? { sideChat: { ...live.thread.session.sideChat, route: this.sideRouteOf(agentId) } }
        : {}),
      status: 'closed',
      error: null,
    })
    this.save(live)
    this.touch(live.id)
    this.deps.agents.sessionsChanged(from)
    this.deps.agents.sessionsChanged(agentId)
    this.deps.diagnostics.event(agentId, 'session taken over', `${live.id} from ${from}`)
  }

  /** Closes the agent's own session of a live session that stays, as a release would. */
  private async letGo(live: Live): Promise<void> {
    const { connection } = live
    const { agentId, acpSessionId } = live.record
    if (live.contextTimer) clearTimeout(live.contextTimer)
    live.contextTimer = null
    this.contextRuns.delete(live.id)
    this.endBackground(live)
    this.clearExtensionUi(live)
    this.clearPendingConfig(live)
    live.agentTurn = false
    live.agyCompletedSubagentIds.clear()
    if (!connection) return
    connection.unregister(acpSessionId, live.target)
    live.connection = null
    this.syncIdleRelease()
    this.deps.mcp?.detached(live.id)
    const runtime = this.deps.agents.runtime(agentId)
    if (acpSessionId && runtime?.init.capabilities.closeSession && !connection.isClosed) {
      await connection.closeSession(acpSessionId).catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `session/close failed for ${live.id}: ${(error as Error).message}`,
        )
      })
    }
  }

  /** What the session's new agent is given with its first turn, from the thread before it took over. */
  private carriedFor(
    live: Live,
    carry: PendingCarry,
    stopAtEntryId: string | null = null,
  ): CarriedContext | null {
    const { order, byId } = live.thread
    let end = order.indexOf(carry.entryId)
    // A missing-history recovery carry has no takeover entry in the thread; stop right before the
    // prompt being sent so the current user message is never duplicated into earlier_conversation.
    if (end < 0 && stopAtEntryId) end = order.indexOf(stopAtEntryId)
    const entries = (end < 0 ? order : order.slice(0, end)).flatMap((id) => {
      const entry = byId[id]
      return entry ? [entry] : []
    })
    return carriedContext(entries, {
      firstAgent: this.firstAgentOf(live.record),
      agentName: (id) => this.deps.agents.name(id),
      fromTurn: carry.fromTurn,
      summarize: carry.summarize === true,
    })
  }

  /**
   * The first turn of a takeover's agent: the conversation it missed goes into its history where
   * its agent takes one, else in front of the prompt, and the takeover's line says what went.
   */
  private async withCarried(
    live: Live,
    connection: AgentConnection,
    carry: PendingCarry,
    wire: PromptBlock[],
    entryId: string | null,
  ): Promise<PromptBlock[]> {
    const { record } = live
    const carried = this.carriedFor(live, carry, entryId)
    let out = wire
    if (carried) {
      let injected = false
      if (connection.injectHistory) {
        injected = await connection
          .injectHistory(record.acpSessionId, carried.messages)
          .catch((error: unknown) => {
            this.deps.diagnostics.log(
              'warn',
              `Could not add the earlier conversation to ${live.id}: ${agentError(error).message}`,
            )
            return false
          })
      }
      if (!injected) out = [{ type: 'text', text: `${carried.text}\n\n` }, ...wire]
      if (live.thread.byId[carry.entryId]?.kind === 'takeover') {
        this.emit(live, [
          {
            op: 'entry.update',
            id: carry.entryId,
            changes: { turns: carried.turns, omitted: carried.omitted, carried: carried.text },
          },
        ])
      }
    }
    delete record.carry
    // An edit from this message gives the conversation to the agent again with the next one.
    if (entryId) record.carried = { entryId, carry }
    else delete record.carried
    // The session it had is its current one now, no longer an earlier agent's to take back.
    record.earlier = record.earlier?.map((item) =>
      item.agentId === record.agentId && item.acpSessionId === record.acpSessionId
        ? { ...item, acpSessionId: '' }
        : item,
    )
    this.save(live)
    return out
  }

  /**
   * What goes ahead of the prompt, before anything carried, for an agent that takes no
   * instructions of the session's own: Kettu's guide while the session reaches Kettu's server,
   * Kettu's memory while it is on, and the instructions of the role it started as. With the first
   * prompt its own session gets, and again after its context was compacted; the thread shows the
   * message as the user wrote it.
   */
  private async aheadText(live: Live, connection: AgentConnection): Promise<string | null> {
    const { record } = live
    const own = connection.ownInstructions && !record.instructionsAhead
    if (own || record.memorySentTo === record.acpSessionId) return null
    // Its creation carried them in its system prompt, which it keeps through a compaction.
    if (record.systemPromptSentTo === record.acpSessionId) return null
    const runtime = this.deps.agents.runtime(record.agentId)
    const servers = this.kettuServers(live.id, record, runtime)
    const tools = servers.length > 0
    // What the session's own instructions would hold, the plan paragraph with the guide.
    const text = record.instructionsAhead
      ? servers
          .flatMap((server) => (server.type === 'stdio' ? [] : (server.prompt ?? [])))
          .join('\n\n')
      : (this.deps.mcp?.guide(
          record.agentId,
          this.suggestModeFor(record, runtime),
          this.usesPlanTool(record, runtime),
        ) ?? '')
    const memory = (await this.memoryFor(live.id, record, tools))?.text ?? null
    const role = record.role ? roleBlock(record.role.title, record.role.instructions) : null
    const workspacePrompt = this.workspacePromptFor(record, runtime)
    const botContext = await this.botMainContextFor(live.id, record)
    return kettuAhead(
      tools && this.deps.mcp && text ? text : null,
      memory,
      role,
      workspacePrompt,
      botContext,
    )
  }

  /** The agent that had the session before any takeover. */
  private firstAgentOf(record: SessionRecord): AgentId {
    return record.earlier?.[0]?.agentId ?? record.agentId
  }

  /** The session's turns as the history tool reads them, numbered over the whole thread. */
  async historyTurns(sessionId: string): Promise<RenderedTurn[]> {
    const live = await this.revive(sessionId)
    return threadTurns(threadEntries(live.thread), this.firstAgentOf(live.record), (id) =>
      this.deps.agents.name(id),
    )
  }

  /**
   * Keeps who sent a message that is not the user's own from this computer, in the thread store
   * beside the thread, since the agent's history never says and a rebuild would lose it.
   */
  private keepOrigin(live: Live, entry: ThreadEntry): void {
    const origin = originOf(entry)
    const store = this.deps.threads
    if (!origin || !store || entry.kind !== 'user') return
    store
      .putOrigin(live.id, { text: originText(entry.content), origin })
      .catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `Could not keep who sent a message of session ${live.id}: ${(error as Error).message}`,
        )
      })
  }

  /** The origins kept for a session's messages, for a thread about to be rebuilt; none on failure. */
  private async keptOrigins(sessionId: string): Promise<StoredOrigin[]> {
    try {
      return (await this.deps.threads?.origins(sessionId)) ?? []
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not read who sent the messages of session ${sessionId}: ${(error as Error).message}`,
      )
      return []
    }
  }

  /** Puts back who sent each message of a rebuilt thread that matches one Kettu kept. */
  private restoreOrigins(live: Live, kept: readonly StoredOrigin[]): void {
    if (kept.length === 0) return
    const found = restoredOrigins(threadEntries(live.thread), kept)
    if (found.size === 0) return
    this.emit(
      live,
      [...found].map(([id, changes]): Patch => ({ op: 'entry.update', id, changes })),
    )
  }

  /** The user entry of a prompt, and the title it gives a session that has none; its entry id. */
  private addPrompt(
    live: Live,
    content: UserContent[],
    now: number,
    from?: FromSession,
    device?: FromDevice,
    approval?: true,
    kettu?: true,
    language?: string,
  ): string {
    const entryId = this.nextId(live)
    const entry: ThreadEntry = {
      kind: 'user',
      id: entryId,
      content,
      at: now,
      ...(from ? { from } : {}),
      ...(device ? { device } : {}),
      ...(approval ? { approval } : {}),
      ...(kettu ? { kettu } : {}),
    }
    this.emit(live, [{ op: 'entry.add', entry }])
    this.keepOrigin(live, entry)
    if (
      live.record.titleSource === undefined &&
      language !== undefined &&
      live.titleLanguage === null
    ) {
      live.titleLanguage = language
    }
    if (live.thread.session.title === null) {
      const title = fallbackTitle(content)
      if (title) {
        this.update(live, { title })
        // The message a written title comes from, which the turn that starts now sends.
        if (live.record.titleSource === undefined) {
          live.titlePrompt = content
          live.titleLanguage = language ?? live.titleLanguage ?? null
        }
      }
    }
    return entryId
  }

  // Attachments: the renderer names each by its record's id; the host fills in the rest from the
  // record, and at send time builds what goes to the agent from what it advertised.

  /** The content with each attachment as its record shows it; refuses one no longer held. */
  private hydrate(content: UserContent[]): UserContent[] {
    let bytes = 0
    const out = content.map((item): UserContent => {
      if (item.type === 'text') bytes += Buffer.byteLength(item.text, 'utf8')
      if (item.type !== 'ref' || item.ref.kind !== 'attachment') return item
      const store = this.deps.attachments
      if (!store) throw invalidParams(t('session.noAttachments'))
      const attachment = store.view(item.ref.attachment.id)
      bytes += promptShare(attachment)
      return { type: 'ref', ref: { kind: 'attachment', attachment } }
    })
    if (bytes > PROMPT_BYTES) throw invalidParams(t('session.promptTooLarge'))
    return out
  }

  /**
   * What goes to the agent for this content, how the thread shows it once sent, and the bytes
   * the thread store keeps for it. Each attachment goes as the agent's prompt capabilities allow.
   */
  private async resolveAttachments(
    live: Live,
    content: readonly UserContent[],
  ): Promise<{
    wire: PromptBlock[]
    shown: UserContent[]
    /** The content with the bytes of the images the thread store keeps, for a composer. */
    written: UserContent[]
    blobs: StoredBlob[]
    ids: string[]
  }> {
    const store = this.deps.attachments
    const prompt = this.deps.agents.status(live.record.agentId).capabilities.prompt
    const wire: PromptBlock[] = []
    const shown: UserContent[] = []
    const written: UserContent[] = []
    const blobs: StoredBlob[] = []
    const ids: string[] = []
    // A pasted text sent as text follows the message's text after a blank line.
    const attach = (block: PromptBlock) => {
      const last = wire.at(-1)
      if (block.type === 'text' && last?.type === 'text') {
        wire[wire.length - 1] = { ...last, text: `${last.text}\n\n${block.text}` }
      } else {
        wire.push(block)
      }
    }
    for (const item of content) {
      if (item.type === 'ref' && item.ref.kind === 'image' && 'blob' in item.ref) {
        // An image the thread store keeps, as a message of a session that came back from it.
        const { blob, mimeType } = item.ref
        const stored = await this.storedBlob(live.id, blob).catch(() => null)
        if (!stored) throw notFound(t('session.attachmentGone', { name: mimeType }))
        const data = Buffer.from(stored.data).toString('base64')
        wire.push({ type: 'image', mimeType: stored.mime, data })
        shown.push(item)
        written.push({ type: 'ref', ref: { kind: 'image', mimeType, data } })
        continue
      }
      written.push(item)
      if (item.type !== 'ref' || item.ref.kind !== 'attachment') {
        wire.push(...promptBlocks([item]))
        shown.push(item)
        continue
      }
      if (item.ref.attachment.sent) {
        // Sent before, as when the agent asked to sign in: again from what the thread keeps.
        attach(await this.resend(live, item.ref.attachment))
        shown.push(item)
        continue
      }
      if (!store) throw invalidParams(t('session.noAttachments'))
      const record = store.get(item.ref.attachment.id)
      const sent = await sendAttachment(store, record, prompt)
      ids.push(record.id)
      if (sent.blob) blobs.push(sent.blob)
      attach(sent.block)
      shown.push({
        type: 'ref',
        ref: { kind: 'attachment', attachment: { ...store.view(record.id), ...sent.changes } },
      })
    }
    const toolSkills = this.deps.toolSkills?.(live.record)
    if (toolSkills && toolSkills.length > 0) {
      const promptText = content
        .filter((item): item is Extract<UserContent, { type: 'text' }> => item.type === 'text')
        .map((item) => item.command?.sent ?? item.text)
        .join('\n')
      const matched = mentionedSkills(
        promptText,
        toolSkills.map((skill) => skill.name),
      )
      if (matched.length > 0) wire.push({ type: 'text', text: skillNotice(matched) })
    }
    // A text file is read again as it goes, so it may have grown since the prompt was counted.
    if (wire.reduce((sum, block) => sum + blockBytes(block), 0) > PROMPT_BYTES) {
      throw invalidParams(t('session.promptTooLarge'))
    }
    return { wire, shown, written, blobs, ids }
  }

  private async resend(live: Live, attachment: Attachment): Promise<PromptBlock> {
    const { uri, name, mimeType, size } = attachment
    if (attachment.type === 'text') {
      const stored = attachment.blob
        ? await this.storedBlob(live.id, attachment.blob).catch(() => null)
        : null
      if (!stored) throw notFound(t('session.attachmentGone', { name }))
      const text = Buffer.from(stored.data).toString('utf8')
      return pastedTextBlock(text, attachment.sent === 'embedded' ? uri : null, stored.mime)
    }
    if (attachment.sent === 'linked' && uri) return linkBlock(uri, name, mimeType, size)
    if (attachment.sent === 'embedded' && uri) {
      const prompt = this.deps.agents.status(live.record.agentId).capabilities.prompt
      const resolved = await resolvePath(fileURLToPath(uri), 'file', name)
      return (await embedFile(resolved.real, uri, name, mimeType, prompt, resolved.size)).block
    }
    const hash = attachment.blob
    const stored = hash ? await this.storedBlob(live.id, hash).catch(() => null) : null
    if (attachment.sent === 'image' && stored) {
      const data = Buffer.from(stored.data).toString('base64')
      return { type: 'image', mimeType: stored.mime, data, ...(uri ? { uri } : {}) }
    }
    throw notFound(t('session.attachmentGone', { name }))
  }

  /** Keeps the sent bytes for the thread store. */
  private commitAttachments(
    live: Live,
    resolved: { shown: UserContent[]; blobs: StoredBlob[]; ids: string[] },
  ): void {
    if (resolved.ids.length === 0) return
    for (const blob of resolved.blobs) live.blobs.set(blob.hash, blob)
    this.showSent(live, resolved.shown)
    this.scheduleCheckpoint(live)
  }

  /**
   * A message held back unsent, as when the session's mode was lost, still names the records
   * its sent copy used; once they go it opens what was sent instead.
   */
  private showSent(live: Live, shown: readonly UserContent[]): void {
    const sent = new Map<string, Attachment>()
    for (const item of shown) {
      if (item.type === 'ref' && item.ref.kind === 'attachment' && item.ref.attachment.sent) {
        sent.set(item.ref.attachment.id, item.ref.attachment)
      }
    }
    const patches: Patch[] = []
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (entry?.kind !== 'user') continue
      let changed = false
      const content = entry.content.map((item): UserContent => {
        if (item.type !== 'ref' || item.ref.kind !== 'attachment') return item
        const attachment = item.ref.attachment.sent ? undefined : sent.get(item.ref.attachment.id)
        if (!attachment) return item
        changed = true
        return { type: 'ref', ref: { kind: 'attachment', attachment } }
      })
      if (changed) patches.push({ op: 'entry.update', id, changes: { content } })
    }
    if (patches.length > 0) this.emit(live, patches)
  }

  async blob(sessionId: string, hash: string): Promise<AttachmentBytes> {
    this.recordOf(sessionId)
    const stored = await this.storedBlob(sessionId, hash)
    if (!stored) throw notFound(t('session.noAttachment'))
    return { mimeType: stored.mime, bytes: toArrayBuffer(stored.data) }
  }

  /**
   * Whether an agent or user entry of the session's thread holds `text`: in memory first, since a
   * reply that is still streaming is not stored yet, then in the thread store.
   */
  async names(sessionId: string, text: string): Promise<boolean> {
    if (!this.records.has(sessionId)) return false
    const thread = this.live.get(sessionId)?.thread
    if (thread && Object.values(thread.byId).some((entry) => entryHolds(entry, text))) return true
    return (await this.deps.threads?.mentions(sessionId, text)) ?? false
  }

  /** A sent attachment's bytes: from memory until the thread store has them. */
  private async storedBlob(sessionId: string, hash: string): Promise<StoredBlob | null> {
    const live = this.live.get(sessionId)
    const pending = live?.blobs.get(hash)
    if (pending) return pending
    return (await this.deps.threads?.blob(sessionId, hash)) ?? null
  }

  // The queue: Kettu's own, for every agent, since ACP has none. One turn runs at a time,
  // and the oldest waiting prompt goes when a turn ends normally.

  /**
   * Queues a prompt behind the running turn, or sends it at once when the session is free and
   * nothing waits, or only a paused queue does. The composer always sends through here, so a
   * prompt sent before it heard that a turn started is queued, not refused.
   */
  async queue(
    sessionId: string,
    input: UserContent[],
    portId?: string,
    device?: FromDevice,
    comments?: QueuedComments,
    options?: { kettu?: true; from?: FromSession; language?: string },
  ): Promise<{ itemId: string | null }> {
    this.assertRegistered(sessionId)
    if (this.recordOf(sessionId).origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.noPrompt'))
    }
    this.refuseIfCannotSend(sessionId)
    const kettu = options?.kettu === true ? (true as const) : undefined
    const from = options?.from
    const language = options?.language
    if (!kettu && !from) {
      this.reportsSent.delete(sessionId)
    }
    const revived = await this.revive(sessionId)
    const { live, content } = kettu
      ? { live: revived, content: this.hydrate(input) }
      : await this.withCommand(revived, this.hydrate(input))
    const { status, queue, queuePaused } = live.thread.session
    if (canSend(status) && (queue.length === 0 || queuePaused) && !this.waitsForWorktree(live)) {
      // At once: another prompt waiting on the same revive must see this turn running.
      this.sendPrompt(live, content, from, portId, device, undefined, kettu, undefined, language)
      return { itemId: null }
    }
    if (!canSend(status) && status !== 'running' && status !== 'awaiting_permission') {
      throw busyError(status)
    }
    const item: QueuedPrompt = {
      id: randomUUID(),
      content,
      at: this.now(),
      ...(from ? { from } : {}),
      ...(device ? { device } : {}),
      ...(comments ? { comments } : {}),
      ...(kettu ? { kettu } : {}),
    }
    // While the agent is idle waiting on background work, steer the follow-up straight in instead
    // of flashing it in the queue bar or trapping it behind a prompt held open by background tasks.
    if (queue.length === 0 && !queuePaused && this.canAutoSteer(live)) {
      return await this.tryAutoSteer(live, item, portId, language)
    }
    if (!kettu && !from) this.deps.onUserPrompt?.(sessionId)
    if (portId !== undefined) live.queuedBy.set(item.id, portId)
    if (language !== undefined) live.queuedLanguages.set(item.id, language)
    this.stopSuggesting(live.id)
    const clearedInterrupted = this.clearInterrupted(live.id, { save: false, touch: false })
    this.update(live, {
      queue: [...queue, item],
      ...(live.thread.session.suggestion ? { suggestion: null } : {}),
      ...(clearedInterrupted ? { interrupted: null } : {}),
    })
    this.persist(live)
    if (clearedInterrupted) this.writeIndexNow()
    this.touch(live.id)
    return { itemId: item.id }
  }

  /**
   * Steers a new user follow-up directly into an open prompt that is idle waiting on background
   * work, falling back to the front of the queue if the turn just ended or refused steering.
   */
  private async tryAutoSteer(
    live: Live,
    item: QueuedPrompt,
    portId?: string,
    language?: string,
  ): Promise<{ itemId: string | null }> {
    const queueAtFront = (tryDrain = true): { itemId: string | null } => {
      if (portId !== undefined) live.queuedBy.set(item.id, portId)
      if (language !== undefined) live.queuedLanguages.set(item.id, language)
      this.update(live, { queue: [item, ...live.thread.session.queue] })
      this.persist(live)
      this.touch(live.id)
      if (tryDrain && canSend(live.thread.session.status) && !live.thread.session.queuePaused) {
        this.drainQueue(live)
        if (!live.thread.session.queue.some((queued) => queued.id === item.id)) {
          return { itemId: null }
        }
      }
      return { itemId: item.id }
    }
    if (!live.turn || live.turn.ended || !live.connection) return queueAtFront()
    if (!isCompactCommand(item.content) && isContextWindowFull(live.thread.session.usage)) {
      queueAtFront(false)
      if (this.canAutoCompact(live)) {
        live.autoSteering = true
        try {
          const outcome = await this.steerAutoCompact(live)
          if (outcome === 'promptRequired' && canSend(live.thread.session.status)) {
            this.startAutoCompact(live)
          }
          return { itemId: item.id }
        } catch (compactError) {
          this.settleWedgedOverflowWait(live, compactError, true)
          return { itemId: item.id }
        } finally {
          live.autoSteering = false
        }
      }
      if (!this.hasRealBackgroundWork(live)) {
        this.settleWedgedOverflowWait(live, null, live.contextOverflowCompactTried)
      } else {
        this.pauseQueue(live)
        this.emitContextOverflowNotice(live, { compactFailed: live.contextOverflowCompactTried })
        this.persist(live)
        this.touch(live.id)
      }
      return { itemId: item.id }
    }
    live.autoSteering = true
    try {
      const resolved = await this.resolveAttachments(live, item.content)
      // Ensure the prior reply segment is closed before starting the new user turn.
      if (live.turn && !live.turn.ended && !live.turn.settledByWait) {
        this.emitWaitingTurnEnd(live, live.turn, this.now())
      }
      const outcome = await live.connection.steer(live.record.acpSessionId, resolved.wire)
      if (outcome === 'promptRequired') return queueAtFront()
      const now = this.now()
      // A follow-up sent while idle waiting on background work begins a new turn rather than
      // steering mid-reply, so it is emitted as a normal user entry (not `steered: true`).
      const entry: ThreadEntry = {
        kind: 'user',
        id: this.nextId(live),
        content: resolved.shown,
        at: now,
        ...(item.from ? { from: item.from } : {}),
        ...(item.device ? { device: item.device } : {}),
        ...(item.approval ? { approval: item.approval } : {}),
        ...(item.kettu ? { kettu: item.kettu } : {}),
      }
      this.emit(live, [{ op: 'entry.add', entry }])
      this.keepOrigin(live, entry)
      this.commitAttachments(live, resolved)
      if (resolved.ids.length > 0) void this.deps.attachments?.release(resolved.ids)
      live.interruptibleWaits.clear()
      if (live.turn && !live.turn.ended) {
        live.turn.entryId = entry.id
        live.turn.content = resolved.shown
        live.turn.written = resolved.written
        live.turn.segmentStartedAt = now
        live.turn.settledByWait = false
        live.turn.waitingTurnEndId = null
        live.turn.hadOutput = false
      }
      live.userTurn = !item.approval && !item.kettu && !item.from
      if (live.userTurn) this.deps.onUserPrompt?.(live.id)
      this.stopSuggesting(live.id)
      this.update(live, {
        waitingBackground: false,
        turnStartedAt: now,
        turnStartUsed: knownUsed(live.thread.session.usage),
        updatedAt: now,
        ...(live.thread.session.suggestion ? { suggestion: null } : {}),
      })
      this.persist(live)
      this.touch(live.id)
      this.skipQuestions(live)
      return { itemId: null }
    } catch (error) {
      if (isContextOverflowError(error)) {
        queueAtFront(false)
        if (this.canAutoCompact(live)) {
          try {
            const outcome = await this.steerAutoCompact(live)
            if (outcome === 'promptRequired' && canSend(live.thread.session.status)) {
              this.startAutoCompact(live)
            }
            return { itemId: item.id }
          } catch (compactError) {
            this.settleWedgedOverflowWait(live, compactError, true)
            return { itemId: item.id }
          }
        }
        this.settleWedgedOverflowWait(live, error, live.contextOverflowCompactTried)
        return { itemId: item.id }
      }
      this.deps.diagnostics.log(
        'warn',
        `Session ${live.id} kept a follow-up queued while waiting on background work: ${String(error)}`,
      )
      return queueAtFront()
    } finally {
      live.autoSteering = false
    }
  }

  async unqueue(sessionId: string, itemId: string, holdForUndo = false): Promise<void> {
    const live = await this.revive(sessionId)
    const { queue } = live.thread.session
    const index = queue.findIndex((item) => item.id === itemId)
    if (index === -1) throw notFound(t('session.noQueued'))
    const item = queue[index]!
    const queuedBy = live.queuedBy.get(itemId)
    const queuedLanguage = live.queuedLanguages.get(itemId)
    const meta = live.kettuQueued.get(itemId)
    live.queuedBy.delete(itemId)
    live.queuedLanguages.delete(itemId)
    live.kettuQueued.delete(itemId)
    const rest = queue.filter((queued) => queued.id !== itemId)
    this.update(live, { queue: rest, ...(rest.length === 0 ? { queuePaused: false } : {}) })
    this.persist(live)
    this.touch(live.id)
    if (holdForUndo) {
      // Replacing an earlier held removal finalizes its attachment cleanup first.
      void this.discardHeldUnqueued(sessionId)
      const timer = setTimeout(() => {
        void this.discardHeldUnqueued(sessionId, item.id)
      }, HELD_UNQUEUED_TTL_MS)
      timer.unref?.()
      this.unqueuedUndo.set(sessionId, {
        item,
        index,
        beforeId: queue[index + 1]?.id ?? null,
        afterId: queue[index - 1]?.id ?? null,
        ...(queuedBy !== undefined ? { queuedBy } : {}),
        ...(queuedLanguage !== undefined ? { queuedLanguage } : {}),
        ...(meta !== undefined ? { kettuMeta: meta } : {}),
        timer,
      })
      return
    }
    meta?.onDropped?.()
  }

  /**
   * Restores a recently removed queued prompt to its original position. If the active turn already
   * finished during the undo window, the queue is kept paused so the message is not sent unasked.
   */
  async restoreUnqueued(sessionId: string, itemId: string): Promise<{ restored: boolean }> {
    this.assertRegistered(sessionId)
    if (this.recordOf(sessionId).origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.noPrompt'))
    }
    this.refuseIfCannotSend(sessionId)
    const held = this.unqueuedUndo.get(sessionId)
    if (!held || held.item.id !== itemId) return { restored: false }
    clearTimeout(held.timer)
    this.unqueuedUndo.delete(sessionId)
    if (held.kettuMeta?.due && !held.kettuMeta.due()) {
      const ids = promptAttachmentIds(held.item)
      held.kettuMeta.onDropped?.()
      if (ids.length > 0) void this.deps.attachments?.release(ids)
      return { restored: false }
    }
    const live = await this.revive(sessionId)
    const { status, queue, queuePaused } = live.thread.session
    if (queue.some((item) => item.id === held.item.id)) return { restored: true }
    if (!canSend(status) && status !== 'running' && status !== 'awaiting_permission') {
      const ids = promptAttachmentIds(held.item)
      held.kettuMeta?.onDropped?.()
      if (ids.length > 0) void this.deps.attachments?.release(ids)
      throw busyError(status)
    }
    const insertAt = restoreQueueIndex(queue, held)
    const nextQueue = [...queue.slice(0, insertAt), held.item, ...queue.slice(insertAt)]
    if (held.queuedBy !== undefined) live.queuedBy.set(held.item.id, held.queuedBy)
    if (held.queuedLanguage !== undefined)
      live.queuedLanguages.set(held.item.id, held.queuedLanguage)
    if (held.kettuMeta !== undefined) live.kettuQueued.set(held.item.id, held.kettuMeta)
    const pause = queuePaused || (canSend(status) && !this.waitsForWorktree(live))
    this.update(live, {
      queue: nextQueue,
      ...(pause ? { queuePaused: true } : {}),
    })
    this.persist(live)
    this.touch(live.id)
    return { restored: true }
  }

  /** Finalizes a held queued removal once its undo window closes or another action supersedes it. */
  async discardUnqueued(sessionId: string, itemId: string): Promise<void> {
    await this.discardHeldUnqueued(sessionId, itemId)
  }

  private async discardHeldUnqueued(sessionId: string, onlyItemId?: string): Promise<void> {
    const held = this.unqueuedUndo.get(sessionId)
    if (!held) return
    if (onlyItemId !== undefined && held.item.id !== onlyItemId) return
    clearTimeout(held.timer)
    this.unqueuedUndo.delete(sessionId)
    const ids = promptAttachmentIds(held.item)
    held.kettuMeta?.onDropped?.()
    if (ids.length > 0) await this.deps.attachments?.release(ids)
  }

  /**
   * Sends a queued prompt into the running turn through `_session/steering`. When the agent
   * answers that no turn is running, the turn is ending: the prompt stays first in the queue.
   */
  async steer(sessionId: string, itemId: string): Promise<void> {
    this.assertRegistered(sessionId)
    await this.steerItem(await this.revive(sessionId), itemId)
  }

  /** Steers a queued prompt; false when the turn was ending and the prompt stays first. */
  private async steerItem(live: Live, itemId: string): Promise<boolean> {
    const item = live.thread.session.queue.find((i) => i.id === itemId)
    if (!item) throw notFound(t('session.noQueued'))
    const queuedMeta = live.kettuQueued.get(itemId)
    if (queuedMeta?.due && !queuedMeta.due()) {
      this.removeQueuedItem(live, itemId, true)
      return false
    }
    if (!this.deps.agents.status(live.record.agentId).capabilities.steering) {
      throw new HostError(
        'restricted',
        t('session.cannotSteer', { agent: this.deps.agents.name(live.record.agentId) }),
      )
    }
    if (!live.turn || live.turn.ended || !live.connection) {
      throw new HostError('busy', t('session.noTurn'))
    }
    const fromWaiting = live.thread.session.waitingBackground === true
    const resolved = await this.resolveAttachments(live, item.content)
    if (fromWaiting && live.turn && !live.turn.ended && !live.turn.settledByWait) {
      this.emitWaitingTurnEnd(live, live.turn, this.now())
    }
    let outcome
    try {
      outcome = await live.connection.steer(live.record.acpSessionId, resolved.wire)
    } catch (error) {
      throw agentError(error)
    }
    const { queue } = live.thread.session
    if (outcome === 'promptRequired') {
      this.update(live, { queue: [item, ...queue.filter((i) => i.id !== itemId)] })
      this.persist(live)
      if (canSend(live.thread.session.status)) this.drainQueue(live)
      return false
    }
    const now = this.now()
    const steered: ThreadEntry = {
      kind: 'user',
      id: this.nextId(live),
      content: resolved.shown,
      at: now,
      ...(fromWaiting ? {} : { steered: true as const }),
      ...(item.from ? { from: item.from } : {}),
      ...(item.device ? { device: item.device } : {}),
      ...(item.approval ? { approval: item.approval } : {}),
      ...(item.kettu ? { kettu: item.kettu } : {}),
    }
    this.emit(live, [{ op: 'entry.add', entry: steered }])
    this.keepOrigin(live, steered)
    this.commitAttachments(live, resolved)
    if (resolved.ids.length > 0) void this.deps.attachments?.release(resolved.ids)
    live.queuedBy.delete(itemId)
    live.queuedLanguages.delete(itemId)
    const deliveredMeta = live.kettuQueued.get(itemId)
    live.kettuQueued.delete(itemId)
    live.interruptibleWaits.clear()
    if (fromWaiting && live.turn && !live.turn.ended) {
      live.turn.entryId = steered.id
      live.turn.content = resolved.shown
      live.turn.written = resolved.written
      live.turn.segmentStartedAt = now
      live.turn.settledByWait = false
      live.turn.waitingTurnEndId = null
      live.turn.hadOutput = false
      live.userTurn = !item.approval && !item.kettu && !item.from
      if (live.userTurn) this.deps.onUserPrompt?.(live.id)
    }
    const rest = queue.filter((i) => i.id !== itemId)
    this.stopSuggesting(live.id)
    this.update(live, {
      queue: rest,
      ...(rest.length === 0 ? { queuePaused: false } : {}),
      ...(live.thread.session.suggestion ? { suggestion: null } : {}),
      ...(fromWaiting
        ? {
            waitingBackground: false,
            turnStartedAt: now,
            turnStartUsed: knownUsed(live.thread.session.usage),
            updatedAt: now,
          }
        : live.thread.session.waitingBackground
          ? { waitingBackground: false }
          : {}),
    })
    deliveredMeta?.onDelivered?.()
    if (item.approval || item.kettu) {
      live.userTurn = false
      if (live.record.origin === 'task') {
        this.deps.task?.current?.turnStarted(live.id, { byUser: false })
      }
    }
    this.persist(live)
    this.touch(live.id)
    this.skipQuestions(live)
    return true
  }

  /**
   * Skips the questions that wait for an answer once a message went into the turn: the agent holds
   * the turn on them and would not read the message, which is the user's answer in words. One the
   * agent does not wait for holds nothing and stays.
   */
  private skipQuestions(live: Live): void {
    for (const [requestId, pending] of [...live.permissions]) {
      if (pending.questions && !pending.nonBlocking) {
        this.respond(live.id, requestId, { answers: [] })
      }
    }
  }

  /**
   * Sends a queued prompt now: into the running turn where the agent steers; otherwise as the next
   * turn, by moving it to the front of the queue and stopping this one.
   */
  async sendNow(sessionId: string, itemId: string): Promise<void> {
    this.assertRegistered(sessionId)
    await this.sendItemNow(await this.revive(sessionId), itemId)
  }

  /** Send now on a live session; `queued` when the turn was ending and the prompt stays first. */
  private async sendItemNow(
    live: Live,
    itemId: string,
  ): Promise<'steered' | 'interrupted' | 'queued'> {
    if (this.deps.agents.status(live.record.agentId).capabilities.steering) {
      return (await this.steerItem(live, itemId)) ? 'steered' : 'queued'
    }
    const { queue } = live.thread.session
    const item = queue.find((i) => i.id === itemId)
    if (!item) throw notFound(t('session.noQueued'))
    if (!live.turn || live.turn.ended) throw new HostError('busy', t('session.noTurn'))
    this.update(live, { queue: [item, ...queue.filter((i) => i.id !== itemId)] })
    this.persist(live)
    live.sendNext = true
    try {
      await this.cancel(live.id)
    } catch (error) {
      // The stop did not go out, so the turn's end pauses the queue as before.
      live.sendNext = false
      throw error
    }
    return 'interrupted'
  }

  async resumeQueue(sessionId: string): Promise<void> {
    this.assertRegistered(sessionId)
    this.refuseIfCannotSend(sessionId)
    const live = await this.revive(sessionId)
    this.update(live, { queuePaused: false })
    if (!this.drainInterSessionSync(live)) this.drainQueue(live)
    if (live.pendingInterSession.length > 0 && this.canSteerInterSession(live)) {
      this.scheduleInterSessionDelivery(live, true)
    } else if (this.canAutoSteer(live)) {
      void this.drainWaitingQueue(live)
    }
    this.persist(live)
    this.touch(live.id)
  }

  /**
   * Sends the oldest waiting prompt when the session is free and the queue is not paused, or even
   * when it is, for the prompt Send now chose.
   */
  private drainQueue(live: Live, chosen = false): void {
    if (
      !this.deps.agents.has(live.record.agentId) ||
      this.deps.agents.isDisabled(live.record.agentId)
    ) {
      return
    }
    const { status, queue, queuePaused } = live.thread.session
    if (
      queue.length === 0 ||
      (queuePaused && !chosen) ||
      !canSend(status) ||
      this.waitsForWorktree(live)
    ) {
      return
    }
    // Kettu's own messages that are no longer due, such as a reminder for a step that reported
    // meanwhile, are dropped as their turn comes.
    const start = queue.findIndex((item) => live.kettuQueued.get(item.id)?.due?.() !== false)
    const dropped = start === -1 ? queue : queue.slice(0, start)
    for (const item of dropped) {
      live.queuedBy.delete(item.id)
      live.queuedLanguages.delete(item.id)
      const meta = live.kettuQueued.get(item.id)
      live.kettuQueued.delete(item.id)
      meta?.onDropped?.()
    }
    const [next, ...rest] = queue.slice(dropped.length)
    if (!next) {
      this.update(live, { queue: [], queuePaused: false })
      this.persist(live)
      return
    }
    if (
      !isCompactCommand(next.content) &&
      isContextWindowFull(live.thread.session.usage) &&
      this.canAutoCompact(live)
    ) {
      if (dropped.length > 0) {
        this.update(live, { queue: [next, ...rest] })
        this.persist(live)
      }
      this.startAutoCompact(live, { chosen })
      return
    }
    this.update(live, { queue: rest, ...(rest.length === 0 ? { queuePaused: false } : {}) })
    const queuedBy = live.queuedBy.get(next.id)
    live.queuedBy.delete(next.id)
    const queuedLanguage = live.queuedLanguages.get(next.id)
    live.queuedLanguages.delete(next.id)
    const meta = live.kettuQueued.get(next.id)
    live.kettuQueued.delete(next.id)
    meta?.onDelivered?.()
    this.sendPrompt(
      live,
      next.content,
      next.from,
      queuedBy,
      next.device,
      next.approval,
      next.kettu,
      undefined,
      queuedLanguage,
    )
  }

  private pauseQueue(live: Live): void {
    if (live.thread.session.queue.length > 0) this.update(live, { queuePaused: true })
  }

  private startTurn(
    live: Live,
    content: UserContent[],
    now: number,
    entryId: string | null = null,
    portId: string | null = null,
    interSession = false,
  ): void {
    const turn = this.openTurn(live, now, content, entryId, portId, false, interSession)
    if (live.record.origin === 'routine' && !live.routineTurnStarted) {
      live.routineTurnStarted = true
      this.deps.routine?.current?.turnStarted(live.id)
    }
    this.maybeWriteTitle(live)
    void this.runTurn(live, turn)
  }

  private openTurn(
    live: Live,
    now: number,
    content: UserContent[],
    entryId: string | null,
    portId: string | null,
    byAgent: boolean,
    interSession = false,
  ): Turn {
    const account = this.deps.agents.has(live.record.agentId)
      ? (this.deps.agents.status(live.record.agentId).account ?? null)
      : null
    const prevExpiry = knownExpiry(cacheExpiry(live.thread.session, account))
    const prevUsed = live.thread.session.usage?.used ?? 0
    const expiredBeforeSend = prevExpiry !== null && now >= prevExpiry.expiresAt
    const knownExpiredBeforeSend = expiredBeforeSend && prevUsed >= CACHE_NOTICE_MIN_TOKENS
    const compactedBeforeTurn = live.compactedSinceBaseline
    live.compactedSinceBaseline = false
    const turn: Turn = {
      startedAt: now,
      segmentStartedAt: now,
      settledByWait: false,
      waitingTurnEndId: null,
      content,
      written: content,
      attachments: [],
      entryId,
      portId,
      ended: false,
      cancelRequested: false,
      fallback: null,
      requested: false,
      byAgent,
      interSession,
      hadOutput: false,
      ends: [],
      suggestion: null,
      markerSuggestion: null,
      cacheCheck: {
        knownExpiredBeforeSend,
        knownTtlBeforeSend: prevExpiry?.ttl ?? null,
        lastRequestAtBeforeSend: live.thread.session.usage?.cache?.lastRequestAt ?? null,
        lastObservedRequestAt: null,
        expiredMidTurn: expiredBeforeSend && !knownExpiredBeforeSend,
        compacted: compactedBeforeTurn,
        requestCount: 0,
      },
    }
    live.turn = turn
    live.cutNoticeId = null
    this.stopSuggesting(live.id)
    live.sender =
      portId === null ? null : { portId, device: this.deps.portDevice?.(portId) ?? null }
    live.scope = newTurnScope()
    live.interruptibleWaits.clear()
    live.failure = null
    // Starting a new turn supersedes any unseen completion/error notice from the previous turn.
    live.unread = false
    live.errorSeen = true
    this.deps.events.seen(live.id)
    // A running turn has no ending, so a list never shows the last one's on it.
    delete live.record.lastTurn
    const clearedInterrupted = this.clearInterrupted(live.id, { save: false, touch: false })
    this.clearContinueTimer(live.id)
    this.continueRetries.delete(live.id)
    this.tellStepLimit(live.record)
    if (live.record.origin === 'task') {
      this.deps.task?.current?.turnStarted(live.id, { byUser: !byAgent && live.userTurn })
    }
    // The touch below sends the count without the suggestions the user talked past.
    this.deps.cards?.turnStarted(live.id)
    this.update(live, {
      status: 'running',
      turnStartedAt: now,
      turnStartUsed: knownUsed(live.thread.session.usage),
      error: null,
      updatedAt: now,
      // Always clear explicitly so replicas that held a suggestion or drop notice drop it.
      suggestion: null,
      cacheDrop: null,
      ...(clearedInterrupted ? { interrupted: null } : {}),
      ...(live.thread.session.waitingBackground ? { waitingBackground: false } : {}),
    })
    this.persist(live)
    if (clearedInterrupted) this.writeIndexNow()
    this.syncRunningSnapshot()
    this.touch(live.id)
    return turn
  }

  /**
   * A turn the agent started between the host's, as when a command it ran in the background
   * ended. It runs as any turn does, with no message, and ends when the agent says it has.
   */
  private agentTurn(live: Live, effect: Extract<MapperEffect, { kind: 'agentTurn' }>): void {
    if (effect.phase === 'started' || effect.phase === 'joined') {
      // A prompt that crossed it joins it, and its turn ends the two as one.
      live.agentTurn = effect.phase === 'started'
      this.followAgentTurn(live)
      return
    }
    live.agentTurn = false
    if (live.unansweredCancel?.byAgent) live.unansweredCancel = null
    const turn = live.turn
    if (!turn?.byAgent || turn.ended) return
    if (effect.phase === 'failed') {
      this.failTurn(live, turn, effect.error)
      return
    }
    const { stopReason, tokens, models } = effect.result
    turn.markerSuggestion = effect.result.markerSuggestion ?? null
    this.endTurn(live, turn, stopReason, tokens, models)
  }

  /**
   * Shows the agent's own turn once no other runs: it can start just as the host's turn ends,
   * before the host has heard that turn's answer.
   */
  private followAgentTurn(live: Live): void {
    if (!live.agentTurn || live.turn || live.closing) return
    this.openTurn(live, this.now(), [], null, null, true)
  }

  /**
   * Starts a written title for the message that gave the session its first title, when a turn of
   * it starts: once, and again on a later turn only after the last try failed 5 minutes ago.
   */
  private maybeWriteTitle(live: Live): void {
    const message = live.titlePrompt
    if (this.stopped || !message || live.titleWriting) return
    if (!this.deps.settings().sessionTitles) return
    if (live.record.origin !== 'user' || live.record.titleSource !== undefined) return
    if (live.record.customTitle !== undefined) return
    if (titleMessageText(message).trim() === '') return
    if (live.titleFailedAt !== null && this.now() - live.titleFailedAt < SUMMARY_RETRY_MS) {
      return
    }
    live.titleWriting = true
    void this.writeTitle(live, message, live.titleLanguage)
  }

  /** Asks the agent's hidden session for a title and applies it, unless another came meanwhile. */
  private async writeTitle(
    live: Live,
    message: UserContent[],
    language: string | null,
  ): Promise<void> {
    const { agentId } = live.record
    const target = lightTarget(
      this.deps.settings().lightModel,
      agentId,
      modelOf(live.thread.session.config),
    )
    const name = this.deps.agents.name(target.agentId)
    try {
      const runtime = await this.deps.agents.ensureReady(agentId)
      if (this.stopped) return
      // Only an agent that titles none has Kettu pay for one; keep titleLanguage so an incoming
      // upstream English title can still be localized into the sending client's UI language.
      if (runtime.init.capabilities.ownTitles !== null) {
        live.titlePrompt = null
        return
      }
      const writer =
        target.agentId === agentId ? runtime : await this.deps.agents.ensureReady(target.agentId)
      if (this.stopped) return
      const title = await this.askTitle(writer, target.model, message, language)
      if (this.stopped) return
      this.applyWrittenTitle(live, title)
    } catch (error) {
      live.titleFailedAt = this.now()
      this.deps.diagnostics.log(
        'warn',
        `${name}: could not title session ${live.id}: ${logText(error)}`,
      )
    } finally {
      live.titleWriting = false
    }
  }

  /** Uses the same title writer for a requirement and falls back to its source session. */
  async titleTask(sessionId: string, text: string, language?: string): Promise<string | null> {
    const live = this.live.get(sessionId)
    const source = live?.record ?? this.records.get(sessionId)
    const message: UserContent[] = [{ type: 'text', text }]
    const firstLine = fallbackTitle(message)
    function usableTitle(title: string | null): string | null {
      return listedTitle(listedTitle(title, text), firstLine)
    }
    if (source && this.deps.settings().sessionTitles && firstLine) {
      const target = lightTarget(
        this.deps.settings().lightModel,
        source.agentId,
        live
          ? (modelOf(live.thread.session.config) ?? source.model ?? null)
          : (source.model ?? null),
      )
      try {
        const writer = await this.deps.agents.ensureReady(target.agentId)
        const title = usableTitle(
          await this.askTitle(writer, target.model, message, language ?? null),
        )
        if (title) return title
      } catch (error) {
        this.deps.diagnostics.log('warn', `Could not title a task: ${logText(error)}`)
      }
    }
    return usableTitle(this.title(sessionId) ?? null)
  }

  private hostTitleLanguage(): string {
    return this.deps.settings().locale ?? 'en'
  }

  private sessionTitleConstraints(): string {
    return sanitizeSessionTitleConstraints(this.deps.settings().sessionTitleConstraints)
  }

  private async askTitle(
    writer: Parameters<typeof writeSessionTitle>[0],
    model: LightTarget['model'],
    message: UserContent[],
    language?: string | null,
  ): Promise<string> {
    await mkdir(this.deps.reportsDir, { recursive: true })
    const constraints = this.sessionTitleConstraints()
    return writeSessionTitle(writer, {
      dir: this.deps.reportsDir,
      model,
      message,
      language: language ?? this.hostTitleLanguage(),
      ...(constraints ? { constraints } : {}),
      log: (line) => this.deps.diagnostics.log('warn', line),
    })
  }

  /** A title a hidden session wrote, under the user's and over the cut first line. */
  private applyWrittenTitle(live: Live, title: string): void {
    const current = this.live.get(live.id)
    const record = current?.record ?? this.records.get(live.id)
    if (!record || record.titleSource !== undefined) return
    this.commitWrittenTitle(live, current, record, title)
  }

  /**
   * On-demand asynchronous localization for an English upstream title pushed or listed by an
   * own-titling agent when the target UI language is non-English. Runs at most once per live
   * session and never overrides user or explicit given titles.
   */
  private maybeLocalizeUpstreamTitle(
    live: Live,
    upstreamTitle: string,
    clientLanguage: string | null,
  ): void {
    if (this.stopped || live.replaying || live.titleLocalizationAttempted) return
    const settings = this.deps.settings()
    if (!settings.sessionTitles) return
    if (!(settings.localizeUpstreamTitles ?? DEFAULT_SETTINGS.general.localizeUpstreamTitles))
      return
    if (live.record.origin !== 'user') return
    if (live.record.customTitle !== undefined || live.record.titleSource !== 'agent') return
    const runtime = this.deps.agents.runtime(live.record.agentId)
    if (!runtime || runtime.init.capabilities.ownTitles === null) return
    const language = clientLanguage ?? this.hostTitleLanguage()
    if (!shouldLocalizeUpstreamTitle(upstreamTitle, language)) return
    live.titleLocalizationAttempted = true
    void this.localizeUpstreamTitle(live, upstreamTitle, language)
  }

  /** Asks the configured lightweight model to localize an upstream title, keeping it on failure. */
  private async localizeUpstreamTitle(
    live: Live,
    upstreamTitle: string,
    language: string,
  ): Promise<void> {
    const { agentId } = live.record
    const target = lightTarget(
      this.deps.settings().lightModel,
      agentId,
      modelOf(live.thread.session.config),
    )
    if (!this.deps.agents.has(target.agentId) || this.deps.agents.isDisabled?.(target.agentId)) {
      return
    }
    const existingRuntime = this.deps.agents.runtime(target.agentId)
    if (existingRuntime && !existingRuntime.connection.hiddenSessions) return
    const name = this.deps.agents.name(target.agentId)
    try {
      const writer = existingRuntime ?? (await this.deps.agents.ensureReady(target.agentId))
      if (this.stopped || !writer.connection.hiddenSessions) return
      await mkdir(this.deps.reportsDir, { recursive: true })
      const constraints = this.sessionTitleConstraints()
      const localized = await localizeSessionTitle(writer, {
        dir: this.deps.reportsDir,
        model: target.model,
        title: upstreamTitle,
        language,
        ...(constraints ? { constraints } : {}),
        log: (line) => this.deps.diagnostics.log('warn', line),
      })
      if (this.stopped) return
      const cleaned = titleWithoutAhead(localized).trim()
      if (!cleaned) return
      if (cleaned.toLowerCase() === upstreamTitle.trim().toLowerCase()) return
      if (expectsNonLatinScript(language) && shouldLocalizeUpstreamTitle(cleaned, language)) return
      this.applyLocalizedTitle(live, cleaned)
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `${name}: could not localize title of session ${live.id}: ${logText(error)}`,
      )
    }
  }

  /** Applies a localized display title over an upstream agent title, under user and given titles. */
  private applyLocalizedTitle(live: Live, title: string): void {
    const current = this.live.get(live.id)
    const record = current?.record ?? this.records.get(live.id)
    if (!record || record.customTitle !== undefined || record.titleSource !== 'agent') return
    this.commitWrittenTitle(live, current, record, title)
  }

  private bumpTitleMutation(sessionId: string): number {
    const next = (this.titleMutationSeq.get(sessionId) ?? 0) + 1
    this.titleMutationSeq.set(sessionId, next)
    return next
  }

  /**
   * Resolves the lightweight model target for manual session title regeneration.
   * Honors a pinned lightweight model strictly; otherwise prefers the session's own hidden-capable
   * agent and falls back to an available hidden-capable agent when the session's agent is disabled
   * or cannot remove hidden sessions cleanly.
   */
  private resolveRegenerateTitleTarget(
    record: SessionRecord,
    sessionModel: string | null,
  ): LightTarget | null {
    const { lightModel } = this.deps.settings()
    if (lightModel.mode === 'pinned') {
      const target = lightTarget(lightModel, record.agentId, sessionModel)
      if (!this.deps.agents.has(target.agentId) || this.deps.agents.isDisabled?.(target.agentId)) {
        return null
      }
      return target
    }
    const sessionAgentAvailable =
      this.deps.agents.has(record.agentId) && !this.deps.agents.isDisabled?.(record.agentId)
    if (sessionAgentAvailable) {
      const existingRuntime = this.deps.agents.runtime(record.agentId)
      if (existingRuntime) {
        if (existingRuntime.connection.hiddenSessions) {
          return lightTarget(lightModel, record.agentId, sessionModel)
        }
      } else if (answersForOthers(record.agentId)) {
        return lightTarget(lightModel, record.agentId, sessionModel)
      }
    }
    const fallback =
      typeof this.deps.agents.ids === 'function' ? (this.lightAgents()[0]?.agentId ?? null) : null
    if (fallback !== null) {
      return lightTarget(lightModel, fallback, null)
    }
    return null
  }

  /**
   * Manually regenerates a session's title with the configured lightweight model from its latest
   * conversation context without inserting any messages into the main thread. Concurrent calls for
   * the same session share one in-flight run.
   */
  regenerateTitle(sessionId: string, language?: string): Promise<{ title: string }> {
    const existing = this.regeneratingTitles.get(sessionId)
    if (existing) return existing
    const run = this.runRegenerateTitle(sessionId, language).finally(() => {
      if (this.regeneratingTitles.get(sessionId) === run) {
        this.regeneratingTitles.delete(sessionId)
      }
    })
    this.regeneratingTitles.set(sessionId, run)
    return run
  }

  private async runRegenerateTitle(
    sessionId: string,
    language?: string,
  ): Promise<{ title: string }> {
    const live = this.live.get(sessionId)
    const record = live?.record ?? this.recordOf(sessionId)
    let entries: ThreadEntry[] = []
    if (live) {
      this.flushPatches(live)
      entries = threadEntries(live.thread)
    } else {
      const stored = await this.readThread(record)
      if (stored) entries = stored.entries.map((item) => item.entry)
    }
    const fallbackTitle =
      record.customTitle ?? sanitizedTitle(live ? live.thread.session.title : record.title)
    const context = titleConversationContext(entries, {
      title: fallbackTitle,
      description: record.description,
    })
    if (context === '') {
      throw new HostError('conflict', t('session.title.noContent'))
    }
    const sessionModel = live
      ? (modelOf(live.thread.session.config) ?? record.model ?? null)
      : (record.model ?? null)
    const target = this.resolveRegenerateTitleTarget(record, sessionModel)
    if (target === null) {
      throw new HostError('agent_error', t('session.title.noAgent'))
    }
    const startSeq = this.titleMutationSeq.get(sessionId) ?? 0
    const agent = this.deps.agents.name(target.agentId)
    let rawTitle: string
    try {
      const writer = await this.deps.agents.ensureReady(target.agentId)
      if (this.stopped) throw new HostError('agent_error', t('session.title.noAgent'))
      await mkdir(this.deps.reportsDir, { recursive: true })
      const constraints = this.sessionTitleConstraints()
      rawTitle = await regenerateSessionTitle(writer, {
        dir: this.deps.reportsDir,
        model: target.model,
        context,
        language: language ?? this.hostTitleLanguage(),
        ...(constraints ? { constraints } : {}),
        log: (line) => this.deps.diagnostics.log('warn', line),
      })
    } catch (error) {
      if (error instanceof HostError) throw error
      const reason = error instanceof Error ? error.message : String(error)
      this.deps.diagnostics.log(
        'warn',
        `${agent}: could not regenerate title of session ${sessionId}: ${logText(error)}`,
      )
      throw new HostError('agent_error', t('session.title.failed', { agent, reason }))
    }
    const cleaned = titleWithoutAhead(rawTitle).trim()
    if (!cleaned) {
      const reason = t('light.noTitle')
      this.deps.diagnostics.log(
        'warn',
        `${agent}: could not regenerate title of session ${sessionId}: its reply held no title`,
      )
      throw new HostError('agent_error', t('session.title.failed', { agent, reason }))
    }
    const currentLive = this.live.get(sessionId)
    const currentRecord = currentLive?.record ?? this.records.get(sessionId)
    if (!currentRecord) throw notFound(t('session.notFound'))
    // Preserve an explicit rename that happened after regeneration started instead of overwriting it.
    if ((this.titleMutationSeq.get(sessionId) ?? 0) !== startSeq) {
      return { title: this.title(sessionId) ?? cleaned }
    }
    this.bumpTitleMutation(sessionId)
    delete currentRecord.customTitle
    currentRecord.titleSource = 'written'
    if (currentLive) {
      currentLive.titlePrompt = null
      currentLive.titleLanguage = null
      currentLive.titleLocalizationAttempted = true
      this.update(currentLive, { title: cleaned })
      this.persist(currentLive)
      this.touch(sessionId)
    } else {
      currentRecord.title = cleaned
      this.saveRecord(sessionId)
    }
    return { title: cleaned }
  }

  private commitWrittenTitle(
    live: Live,
    current: Live | undefined,
    record: SessionRecord,
    title: string,
  ): void {
    record.titleSource = 'written'
    if (current) {
      current.titlePrompt = null
      current.titleLanguage = null
      this.update(current, { title })
      this.persist(current)
      this.touch(current.id)
      return
    }
    record.title = title
    this.saveRecord(live.id)
  }

  /**
   * `session/fork`: a new session that starts from this one's history, or from the reply that
   * `entryId` names up to the end of its turn. The agent keeps the history; the fork shows a copy
   * of this thread until it is replayed on a later open. While a turn runs, the fork ends at the
   * reply before it, or at the one named, and the turn goes on in this session.
   */
  /**
   * A fork of a session in a worktree gets a worktree of its own, cut from the source's branch,
   * unless `worktree` is `same`: two sessions changing one folder would overwrite each other.
   */
  async fork(
    sessionId: string,
    entryId?: string,
    worktree: 'new' | 'same' = 'new',
  ): Promise<SessionSummary> {
    if (this.recordOf(sessionId).origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.noFork'))
    }
    const source = await this.revive(sessionId)
    // Whole-session forks copy the agent's session, so a pending rewind must cut it first.
    // Forks from an explicit reply pass a fork point and leave any pending rewind on source intact.
    if (entryId === undefined && source.record.rewound) {
      await this.applyRewind(source).catch((error: unknown) => {
        throw agentError(error)
      })
    }
    const status = source.thread.session.status
    const turnRuns = status === 'running' || status === 'awaiting_permission'
    if (
      status !== 'closed' &&
      !turnRuns &&
      (status !== 'ready' || (!source.connection && !source.record.rewound))
    ) {
      throw busyError(status)
    }
    const at = entryId ?? (turnRuns ? replyBeforeTurn(source.thread) : undefined)
    // While source has an unapplied rewind, the agent still holds set-aside turns past the end of
    // source.thread, so an explicit reply fork must always carry a ForkPoint.
    const cut = at === undefined ? null : forkCut(source.thread, at, Boolean(source.record.rewound))
    // Nothing before the running turn, or a reply of it, has no end to cut at yet.
    if (turnRuns && cut === null) throw busyError(status)
    // A reply of an agent that had the session before goes to that agent, as a takeover would.
    const writer =
      at === undefined
        ? source.record.agentId
        : writerOf(source.thread, at, this.firstAgentOf(source.record))
    if (cut && writer !== source.record.agentId)
      return this.forkToEarlier(source, cut.entries, writer)
    // Not every agent forks a session it does not have open, so a closed one attaches first.
    try {
      await this.attachClosed(source)
    } catch (error) {
      throw agentError(error)
    }
    const runtime = await this.deps.agents.ensureReady(source.record.agentId)
    if (!runtime.init.capabilities.forkSession) {
      throw new HostError(
        'agent_unavailable',
        t('session.cannotFork', { agent: this.deps.agents.name(source.record.agentId) }),
      )
    }
    if (cut && !runtime.init.capabilities.forkAtMessage) {
      // Without a reply to name, the session menu's fork cannot say where a running turn starts.
      if (entryId === undefined) throw busyError(status)
      throw new HostError(
        'agent_unavailable',
        t('session.cannotForkAt', { agent: this.deps.agents.name(source.record.agentId) }),
      )
    }
    // A closed session takes prompts while it attaches; a turn that started since then wins,
    // unless the fork ends at a reply, which that turn does not change.
    const after = source.thread.session.status
    if (after !== 'ready' && !(cut && (after === 'running' || after === 'awaiting_permission'))) {
      throw busyError(after)
    }
    // Subagent cards point at the source's sub-sessions, which the fork does not have.
    const entries = (cut?.entries ?? threadEntries(source.thread)).filter(
      (entry) => entry.kind !== 'subagent',
    )
    // Read now, so the reads go before a delete of the source that would take the bytes with it.
    const reading = Promise.all(
      [...storedBlobs(entries)].map((hash) => this.storedBlob(source.id, hash).catch(() => null)),
    )
    const forkId = randomUUID()
    const own = await this.forkWorktree(source.record, worktree)
    let setup
    try {
      setup = await runtime.connection.forkSession(
        source.record.acpSessionId,
        own?.path ?? workDir(source.record),
        await this.attachOptions(forkId, source.record, runtime),
        cut?.point,
      )
    } catch (error) {
      this.deps.mcp?.detached(forkId)
      if (own) void this.discardWorktree(source.record.projectPath, own)
      throw agentError(error)
    }
    const blobs = (await reading).filter((blob) => blob !== null)
    const now = this.now()
    const sourceTitle = source.record.customTitle ?? source.thread.session.title
    const title =
      sourceTitle === null
        ? null
        : forkTitle(forkBase(sourceTitle), this.titlesIn(source.record.projectPath))
    const record: SessionRecord = {
      ...source.record,
      ...(source.record.folders ? { folders: [...source.record.folders] } : {}),
      origin: 'user',
      id: forkId,
      acpSessionId: setup.sessionId,
      title,
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      branch: null,
      ...(own ? { worktree: own } : {}),
    }
    if (own) delete record.folders
    // A queued prompt, the attachments it holds, and the source's pin or archive stay with it.
    delete record.bot
    delete record.queue
    delete record.rewound
    delete record.carried
    delete record.pinnedAt
    delete record.archivedAt
    delete record.leftSubSessions
    delete record.routine
    delete record.task
    delete record.interrupted
    delete record.sessionAlwaysAllow
    if (record.origin === 'task') record.origin = 'user'
    // A title of its own, so one the agent reports from the copied history does not replace it.
    if (title === null) delete record.customTitle
    else record.customTitle = title
    this.stampConfig(record)
    const live = this.makeLive(record, false, 'starting')
    live.unread = false
    live.used = true
    live.blobs = new Map(blobs.map((blob) => [blob.hash, blob]))
    const forkRefs = setup.refs ? new Map(Object.entries(setup.refs)) : null
    const forkedEntries =
      forkRefs && forkRefs.size > 0
        ? entries.map((entry) => {
            if (entry.kind !== 'user' || !entry.agentRef) return entry
            const ref = forkRefs.get(entry.agentRef)
            return ref ? { ...entry, agentRef: ref } : entry
          })
        : entries
    for (const entry of forkedEntries) live.counter = Math.max(live.counter, idNumber(entry.id))
    this.emit(
      live,
      forkedEntries.map((entry) => ({ op: 'entry.add', entry })),
    )
    // Until its values are set, the fork shows and stores the source's, so one closed or stopped
    // meanwhile gets them from its next attach. It takes its connection only then, as an attach
    // does, so what the agent sends meanwhile waits rather than change them.
    this.update(live, {
      acpSessionId: setup.sessionId,
      config: source.thread.session.config,
      // Nothing records the context or the totals at an earlier reply.
      usage: cut ? null : source.thread.session.usage,
    })
    this.save(live)
    this.touch(live.id)
    if (own) this.prepareWorktree(record.projectPath, own)
    // Not every agent carries the source's settings over to a fork, such as its model.
    const carried = source.thread.session.config
    const carriedValues = agentValues(carried)
    const { connection } = runtime
    const gone = (): boolean => live.closing || this.live.get(live.id) !== live
    const config = await this.applyStartOptions(live, connection, carriedValues, {
      restore: true,
      from: mergeConfig(source.thread.session.config, setup.config),
      stop: () => gone() || connection.isClosed,
      resend: resentOnResume(record.agentId, carriedValues),
    })
    if (gone()) {
      await this.closeUnseen(live, runtime)
      // A closed fork stays listed.
      if (!live.removing && this.has(live.id)) return this.summary(live.id)
      throw removedWhileStarting()
    }
    if (connection.isClosed) {
      // The agent went while the values were set, which leaves the fork stored and closed. Its
      // values were not refused, only not set, so there is nothing to say.
      this.update(live, { status: 'closed' })
    } else {
      this.attach(live, connection)
      this.update(live, { config })
      const notice = lostValuesNotice(lostValues(carried, config))
      if (notice) {
        this.emit(live, [
          {
            op: 'entry.add',
            entry: {
              kind: 'notice',
              id: this.nextId(live),
              ...notice,
              after: agentEntryBefore(live.thread),
            },
          },
        ])
      }
      this.update(live, { status: 'ready' })
    }
    this.persist(live)
    this.touch(live.id)
    return this.summary(live.id)
  }

  /**
   * A fork that an earlier agent of the source takes on: no fork of its own session, which ended
   * before the reply's turn did, but a session of its own given the conversation up to the reply.
   */
  private async forkToEarlier(
    source: Live,
    entries: ThreadEntry[],
    agentId: AgentId,
  ): Promise<SessionSummary> {
    this.deps.agents.assertEnabled(agentId)
    const kept = entries.filter((entry) => entry.kind !== 'subagent')
    const blobs = (
      await Promise.all(
        [...storedBlobs(kept)].map((hash) => this.storedBlob(source.id, hash).catch(() => null)),
      )
    ).filter((blob) => blob !== null)
    const now = this.now()
    const sourceTitle = source.record.customTitle ?? source.thread.session.title
    const title =
      sourceTitle === null
        ? null
        : forkTitle(forkBase(sourceTitle), this.titlesIn(source.record.projectPath))
    const ids = new Set(kept.map((entry) => entry.id))
    const record: SessionRecord = {
      ...source.record,
      origin: 'user',
      id: randomUUID(),
      agentId,
      acpSessionId: '',
      title,
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      branch: null,
    }
    for (const key of [
      'bot',
      'queue',
      'rewound',
      'carried',
      'pinnedAt',
      'archivedAt',
      'leftSubSessions',
      'routine',
      'task',
      'configDir',
      'cache',
      'model',
      'config',
      'suggestRoute',
      'interrupted',
      'sessionAlwaysAllow',
    ] as const) {
      delete record[key]
    }
    if (title === null) delete record.customTitle
    else record.customTitle = title
    // The takeovers it keeps, none of whose sessions it resumes: they belong to the source.
    const earlier = (source.record.earlier ?? [])
      .filter((item) => ids.has(item.endedAt))
      .map((item) => ({ ...item, acpSessionId: '' }))
    if (earlier.length > 0) record.earlier = earlier
    else delete record.earlier
    const live = this.makeLive(record, false, 'starting')
    live.unread = false
    live.used = true
    live.blobs = new Map(blobs.map((blob) => [blob.hash, blob]))
    for (const entry of kept) live.counter = Math.max(live.counter, idNumber(entry.id))
    const entryId = this.nextId(live)
    record.carry = { entryId, fromTurn: 1 }
    this.emit(
      live,
      kept.map((entry): Patch => ({ op: 'entry.add', entry })),
    )
    this.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'takeover',
          id: entryId,
          agentId,
          turns: 0,
          omitted: 0,
          carried: '',
          after: agentEntryBefore(live.thread),
        },
      },
    ])
    this.update(live, {
      agentId,
      acpSessionId: '',
      config: this.deps.options?.get(agentId)?.config ?? [],
      usage: null,
      status: 'closed',
    })
    this.save(live)
    this.persist(live)
    this.touch(live.id)
    return this.summary(live.id)
  }

  private async runTurn(live: Live, turn: Turn): Promise<void> {
    if (live.record.rewound) {
      // An edit waits to be sent: the agent's session is cut there before the message goes.
      try {
        await this.applyRewind(live)
      } catch (error) {
        if (!turn.ended) this.failTurn(live, turn, error)
        return
      }
      if (turn.ended) return
    }
    let connection: AgentConnection
    try {
      if (
        live.releaseAfterIdle !== null &&
        live.connection !== null &&
        !live.background &&
        live.scheduled === 0 &&
        this.workingSubagents(live).length === 0 &&
        this.canReopen(live)
      ) {
        const why = live.releaseAfterIdle
        live.releaseAfterIdle = null
        this.deps.diagnostics.event(live.record.agentId, 'session released', `${live.id}: ${why}`)
        await this.detachStale(live)
        if (turn.ended) return
      }
      connection = await this.connect(live)
    } catch (error) {
      if (!turn.ended) this.failConnect(live, turn, error)
      return
    }
    if (turn.ended) return
    try {
      const resolved = await this.resolveAttachments(live, turn.content)
      if (turn.ended) return
      // A message given back goes to a composer, which sends an image with its bytes.
      turn.written = resolved.written
      if (resolved.ids.length > 0) {
        const entry = turn.entryId ? live.thread.byId[turn.entryId] : undefined
        if (entry?.kind === 'user') {
          this.emit(live, [
            { op: 'entry.update', id: entry.id, changes: { content: resolved.shown } },
          ])
        }
      }
      const carry = live.record.carry
      const carried = carry
        ? await this.withCarried(live, connection, carry, resolved.wire, turn.entryId)
        : resolved.wire
      // A slash command must open the prompt to be one, so what goes ahead waits for the next.
      const slash = opensWithCommand(resolved.wire)
      const ahead = slash ? null : await this.aheadText(live, connection)
      if (turn.ended) return
      let wire = carried
      if (ahead) {
        live.record.memorySentTo = live.record.acpSessionId
        if (
          harnessOf(live.record.agentId) === 'antigravity' &&
          live.record.origin !== 'subagent' &&
          live.record.suggestRoute === undefined
        ) {
          live.record.suggestRoute = this.deps.settings().promptSuggestions
            ? agySuggestMode()
            : 'off'
        }
        if (turn.entryId) live.record.memorySentAt = turn.entryId
        else delete live.record.memorySentAt
        this.dirtyBotContextSessions.delete(live.id)
        this.persist(live)
        wire = [{ type: 'text', text: `${ahead}\n\n` }, ...carried]
      } else if (!slash && this.dirtyBotContextSessions.has(live.id)) {
        const botContext = await this.botMainContextFor(live.id, live.record)
        if (turn.ended) return
        this.dirtyBotContextSessions.delete(live.id)
        if (botContext) {
          wire = [{ type: 'text', text: `${botContext}\n\n` }, ...carried]
        }
      }
      const attached = await this.pluginAttachments(live, turn, resolved.wire)
      if (turn.ended) return
      if (attached.length > 0) wire = [...wire, ...attached]
      const entryId = turn.entryId
      const sent = (ref: string): void => {
        if (!entryId || live.thread.byId[entryId]?.kind !== 'user') return
        this.emit(live, [{ op: 'entry.update', id: entryId, changes: { agentRef: ref } }])
      }
      const sending = (
        turn.interSession
          ? connection.prompt(live.record.acpSessionId, wire, sent, { interSession: true })
          : connection.prompt(live.record.acpSessionId, wire, sent)
      ).finally(() => {
        if (live.unansweredCancel === turn) live.unansweredCancel = null
      })
      this.refreshContext(live)
      // Sent: a retry after a failed sign-in sends what the thread shows, and the records stay
      // until the turn ends, in case its message is given back.
      this.commitAttachments(live, resolved)
      turn.attachments = resolved.ids
      turn.content = resolved.shown
      const result = await sending
      if (turn.ended) return
      turn.markerSuggestion = result.markerSuggestion ?? null
      this.deps.agents.signedIn(live.record.agentId)
      this.endTurn(live, turn, result.stopReason, result.tokens, result.models)
    } catch (error) {
      if (turn.ended) return
      this.failTurn(live, turn, error)
    }
  }

  /**
   * What plugins attach to the message of a turn, as blocks after what the user wrote, which is
   * left as it is; the message shows what each plugin attached. Only a message the user wrote is
   * offered, and not one that is a command of the agent's own.
   */
  private async pluginAttachments(
    live: Live,
    turn: Turn,
    wire: readonly PromptBlock[],
  ): Promise<PromptBlock[]> {
    const plugins = this.deps.plugins
    const entry = turn.entryId ? live.thread.byId[turn.entryId] : undefined
    if (
      !plugins ||
      live.record.origin !== 'user' ||
      entry?.kind !== 'user' ||
      entry.approval ||
      entry.kettu ||
      entry.from
    ) {
      return []
    }
    const mentioned = entry.content.flatMap((item) =>
      item.type === 'ref' && item.ref.kind === 'plugin' ? [item.ref] : [],
    )
    // A command of the agent's own is not offered to the hooks, but what the user mentioned goes.
    const hooked = plugins.wants('session.beforeSend') && !opensWithCommand(wire)
    if (!hooked && mentioned.length === 0) return []
    const text = wire.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n\n')
    const summary = this.summary(live.id)
    const [chosen, hooks] = await Promise.all([
      mentioned.length > 0 ? plugins.mentions(summary, mentioned) : [],
      hooked ? plugins.attachments(summary, text) : [],
    ])
    const given = [...chosen, ...hooks]
    if (given.length === 0 || turn.ended) return []
    // What the message already holds counts toward the prompt's limit; what does not fit is left out.
    let bytes = wire.reduce((sum, block) => sum + blockBytes(block), 0)
    const blocks: PromptBlock[] = []
    const kept: PluginAttachment[] = []
    for (const item of given) {
      const block: PromptBlock = { type: 'text', text: attachmentText(item) }
      bytes += blockBytes(block)
      if (bytes > PROMPT_BYTES) break
      blocks.push(block)
      kept.push(item)
    }
    if (kept.length === 0) return []
    const byPlugin = new Map<string, PluginAttached>()
    for (const item of kept) {
      const group = byPlugin.get(item.pluginId) ?? {
        pluginId: item.pluginId,
        plugin: item.plugin,
        items: [],
      }
      group.items.push({
        ...(item.title === undefined ? {} : { title: item.title }),
        text: item.text,
        ...(item.failed === undefined ? {} : { failed: item.failed }),
        ...(item.detail === undefined ? {} : { detail: item.detail }),
      })
      byPlugin.set(item.pluginId, group)
    }
    this.emit(live, [
      { op: 'entry.update', id: entry.id, changes: { attached: [...byPlugin.values()] } },
    ])
    return blocks
  }

  /**
   * Ends streaming on open agent and thought entries without touching in-progress tool calls,
   * used when an agent finishes speaking and pauses to wait for background tasks.
   */
  private closeStreamingEntries(live: Live): void {
    const now = this.now()
    const patches: Patch[] = []
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if ((entry?.kind === 'agent' || entry?.kind === 'thought') && entry.streaming) {
        const startedAt = live.scope.thoughts.get(id)
        patches.push({
          op: 'entry.update',
          id,
          changes:
            entry.kind === 'thought' && startedAt !== undefined
              ? { streaming: false, durationMs: Math.max(0, now - startedAt) }
              : { streaming: false },
        })
      }
    }
    live.scope.thoughts.clear()
    if (patches.length > 0) this.emit(live, patches)
  }

  /** Number of pending requests currently blocking the running turn. */
  private blockingWaitingCount(live: Live): number {
    const nonBlocking =
      [...live.permissions.values()].filter((p) => p.nonBlocking).length +
      live.workRequests.size +
      live.lateCards.size
    return Math.max(0, waitingCount(live) - nonBlocking)
  }

  /** Whether follow-up messages can be steered straight into an open prompt waiting on background work. */
  private canAutoSteer(live: Live): boolean {
    return (
      !live.autoSteering &&
      !live.wakingInterruptible &&
      !live.deliveringInterSession &&
      live.thread.session.waitingBackground === true &&
      live.thread.session.status === 'running' &&
      live.turn !== null &&
      !live.turn.ended &&
      !live.turn.autoCompact &&
      !this.hasActiveCompaction(live) &&
      live.connection !== null &&
      this.blockingWaitingCount(live) === 0 &&
      this.deps.agents.status(live.record.agentId).capabilities.steering
    )
  }

  /** Whether Kettu may run an automatic `/compact` turn to recover from context overflow. */
  private canAutoCompact(live: Live): boolean {
    if (
      this.stopped ||
      live.closing ||
      live.removing ||
      live.record.origin === 'subagent' ||
      live.record.rewound !== undefined ||
      live.contextOverflowCompactTried ||
      this.waitsForWorktree(live)
    ) {
      return false
    }
    const { agentId } = live.record
    if (!this.deps.agents.has(agentId) || this.deps.agents.isDisabled(agentId)) return false
    const version = this.deps.agents.runtime(agentId)?.init.version ?? live.harnessVersion
    return supportsCompactCommand(agentId, live.thread.session.commands, version)
  }

  /** Whether the session's agent supports `/compact` at all, for actionable overflow guidance. */
  private agentSupportsCompact(live: Live): boolean {
    const { agentId } = live.record
    const version = this.deps.agents.has(agentId)
      ? (this.deps.agents.runtime(agentId)?.init.version ?? live.harnessVersion)
      : live.harnessVersion
    return supportsCompactCommand(agentId, live.thread.session.commands, version)
  }

  /** Whether the session has active background commands, timers, or running subagents. */
  private hasRealBackgroundWork(live: Live): boolean {
    return (
      live.background ||
      live.scheduled > 0 ||
      this.workingSubagents(live).length > 0 ||
      (live.thread.session.background?.some((task) => task.status === 'running') ?? false)
    )
  }

  /** Starts a Kettu-initiated `/compact` turn to recover from context overflow. */
  private startAutoCompact(live: Live, options: NonNullable<Turn['autoCompact']> = {}): void {
    live.contextOverflowCompactTried = true
    live.used = true
    live.userTurn = false
    const now = this.now()
    const turn = this.openTurn(
      live,
      now,
      [{ type: 'text', text: '/compact' }],
      null,
      null,
      false,
      false,
    )
    turn.autoCompact = options
    void this.runTurn(live, turn)
  }

  /** Emits an actionable context-overflow notice once per overflow episode, reusing an id if given. */
  private emitContextOverflowNotice(
    live: Live,
    options: {
      compactFailed: boolean
      detail?: string | null
      noticeId?: string | null
      retryable?: boolean
    },
  ): void {
    const agentName = this.deps.agents.name(live.record.agentId)
    const notice = contextOverflowNotice(agentName, {
      compactSupported: this.agentSupportsCompact(live),
      compactFailed: options.compactFailed,
      detail: options.detail,
      retryable: options.retryable === true,
    })
    const reuseId =
      options.noticeId && live.thread.byId[options.noticeId]?.kind === 'notice'
        ? options.noticeId
        : null
    if (!reuseId && live.contextOverflowNoticeShown) return
    live.contextOverflowNoticeShown = true
    this.emit(live, [
      reuseId
        ? {
            op: 'entry.update',
            id: reuseId,
            changes: {
              severity: 'error',
              ...notice,
            },
          }
        : {
            op: 'entry.add',
            entry: {
              kind: 'notice',
              id: this.nextId(live),
              severity: 'error',
              ...notice,
              after: agentEntryBefore(live.thread),
            },
          },
    ])
  }

  /**
   * Steers `/compact` into an open prompt waiting on background work before delivering queued
   * follow-ups when context has reached or exceeded 100%.
   */
  private async steerAutoCompact(live: Live): Promise<'injected' | 'promptRequired'> {
    if (!live.turn || live.turn.ended || !live.connection) return 'promptRequired'
    if (!live.turn.settledByWait) {
      this.emitWaitingTurnEnd(live, live.turn, this.now())
    }
    let outcome: 'injected' | 'promptRequired'
    try {
      outcome = await live.connection.steer(live.record.acpSessionId, [
        { type: 'text', text: '/compact' },
      ])
    } catch (error) {
      live.contextOverflowCompactTried = true
      throw error
    }
    if (outcome === 'promptRequired') return 'promptRequired'
    live.contextOverflowCompactTried = true
    const now = this.now()
    if (live.turn && !live.turn.ended) {
      live.turn.segmentStartedAt = now
      live.turn.settledByWait = false
      live.turn.waitingTurnEndId = null
      live.turn.hadOutput = false
      live.turn.autoCompact = {}
    }
    live.interruptibleWaits.clear()
    this.stopSuggesting(live.id)
    this.update(live, {
      waitingBackground: false,
      turnStartedAt: now,
      turnStartUsed: knownUsed(live.thread.session.usage),
      updatedAt: now,
      ...(live.thread.session.suggestion ? { suggestion: null } : {}),
    })
    this.persist(live)
    this.touch(live.id)
    return 'injected'
  }

  /**
   * Unblocks a background-waiting session that cannot continue past 100% context: pauses the
   * queue, surfaces an actionable notice, and settles the wedged turn cleanly to `ready`.
   */
  private settleWedgedOverflowWait(live: Live, error: unknown, compactFailed: boolean): void {
    this.pauseQueue(live)
    const turn = live.turn
    if (turn && !turn.ended) {
      const connection = live.connection
      const acpSessionId = live.record.acpSessionId
      if (connection && acpSessionId) {
        void connection.cancel(acpSessionId).catch(() => {})
      }
      if (error !== null) {
        this.failTurn(live, turn, error, { forceContextOverflow: true, compactFailed })
        return
      }
      this.finishTurn(live, turn, 'end_turn')
      const now = this.now()
      const overflowTitle = t('notice.contextOverflow.title')
      this.emitContextOverflowNotice(live, { compactFailed })
      this.update(live, {
        status: 'ready',
        turnStartedAt: null,
        turnStartUsed: null,
        updatedAt: now,
        error: { message: overflowTitle },
      })
      this.persist(live)
      this.touch(live.id)
      const routineTurn =
        this.reportRun(live, {
          stopReason: null,
          error: { message: overflowTitle },
          usage: null,
          turn,
        }) || this.reportStep(live, turn)
      this.resolveAutoFixTurn(live.id, { ok: false, error: overflowTitle })
      if (!routineTurn) {
        this.deps.events.attention(live.id, 'error', this.titleOf(live), overflowTitle)
      }
      this.checkpoint(live)
      return
    }
    this.emitContextOverflowNotice(live, {
      compactFailed,
      detail: error ? agentError(error).message : null,
    })
    this.persist(live)
    this.touch(live.id)
  }

  /**
   * Whether the active turn currently has non-sleep tool calls or compaction in flight, which must
   * not be interrupted to deliver a queued workflow handoff.
   */
  private hasActiveNonSleepWork(live: Live): boolean {
    if (!live.turn || live.turn.ended) return false
    const runningOn = callsRunningOn(live.thread.session)
    for (const entry of this.turnEntries(live, live.turn)) {
      if (entry.kind === 'compaction' && entry.status === 'in_progress') return true
      if (
        entry.kind === 'tool' &&
        (entry.status === 'pending' || entry.status === 'in_progress') &&
        !runningOn.has(entry.id) &&
        !live.interruptibleWaits.has(entry.id) &&
        !isSleepToolEntry(entry) &&
        // An answered user-input question keeps `status: 'pending'` until turn end because Codex
        // sends no item/completed for it; once settled it is no longer active tool work.
        !(
          entry.question !== undefined &&
          entry.permission === null &&
          entry.permissionResult !== null
        )
      ) {
        return true
      }
    }
    return false
  }

  /** Whether the running turn is in an interruptible wait (sleep tool or background wait). */
  private hasInterruptibleWait(live: Live): boolean {
    if (live.thread.session.waitingBackground === true) return true
    if (live.interruptibleWaits.size > 0) return true
    if (!live.turn || live.turn.ended) return false
    return this.turnEntries(live, live.turn).some((entry) => isSleepToolEntry(entry))
  }

  /**
   * Whether a workflow handoff may wake the running turn now: the turn is active, no blocking user
   * card is open, an interruptible wait is active, and no non-sleep work runs alongside it.
   */
  private canWakeInterruptible(live: Live): boolean {
    return (
      !live.autoSteering &&
      !live.wakingInterruptible &&
      !live.deliveringInterSession &&
      live.thread.session.status === 'running' &&
      live.turn !== null &&
      !live.turn.ended &&
      live.connection !== null &&
      this.blockingWaitingCount(live) === 0 &&
      this.hasInterruptibleWait(live) &&
      !this.hasActiveNonSleepWork(live)
    )
  }

  private hasQueuedWake(live: Live): boolean {
    return live.thread.session.queue.some(
      (item) => live.kettuQueued.get(item.id)?.wakeInterruptible === true,
    )
  }

  /** Drops any leading Kettu-queued items whose `due` predicate has turned false. */
  private dropStaleKettuPrefix(live: Live): void {
    const { queue } = live.thread.session
    if (queue.length === 0) return
    const start = queue.findIndex((item) => live.kettuQueued.get(item.id)?.due?.() !== false)
    const dropped = start === -1 ? queue : queue.slice(0, start)
    if (dropped.length === 0) return
    for (const item of dropped) {
      live.queuedBy.delete(item.id)
      live.queuedLanguages.delete(item.id)
      const meta = live.kettuQueued.get(item.id)
      live.kettuQueued.delete(item.id)
      meta?.onDropped?.()
    }
    const kept = queue.slice(dropped.length)
    this.update(live, { queue: kept, ...(kept.length === 0 ? { queuePaused: false } : {}) })
    this.persist(live)
    if (kept.length === 0) this.touch(live.id)
  }

  /** Removes a single queued item and notifies its drop hook when requested. */
  private removeQueuedItem(live: Live, itemId: string, notifyDrop: boolean): void {
    const { queue } = live.thread.session
    if (!queue.some((item) => item.id === itemId)) return
    live.queuedBy.delete(itemId)
    live.queuedLanguages.delete(itemId)
    const meta = live.kettuQueued.get(itemId)
    live.kettuQueued.delete(itemId)
    const rest = queue.filter((item) => item.id !== itemId)
    this.update(live, { queue: rest, ...(rest.length === 0 ? { queuePaused: false } : {}) })
    this.persist(live)
    this.touch(live.id)
    if (notifyDrop) meta?.onDropped?.()
  }

  /**
   * Delivers a queued Kettu prompt into a running turn that is blocked only in an interruptible
   * wait: via steering when supported, otherwise by interrupting the sleep turn so `endTurn`
   * immediately drains the prompt as the next turn.
   */
  private async wakeQueuedItem(
    live: Live,
    itemId: string,
    steerOnly: boolean,
  ): Promise<StepSendDelivery> {
    const meta = live.kettuQueued.get(itemId)
    if (meta?.due && !meta.due()) {
      this.removeQueuedItem(live, itemId, true)
      return 'dropped'
    }
    if (steerOnly) live.autoSteering = true
    else live.wakingInterruptible = true
    try {
      const supportsSteering = this.deps.agents.status(live.record.agentId).capabilities.steering
      if (supportsSteering) {
        const steered = await this.steerItem(live, itemId)
        if (steered) return 'steered'
        if (meta?.due && !meta.due()) return 'dropped'
        return live.thread.session.queue.some((item) => item.id === itemId) ? 'queued' : 'sent'
      }
      if (steerOnly) return 'queued'
      await this.sendItemNow(live, itemId)
      return live.thread.session.queue.some((item) => item.id === itemId) ? 'queued' : 'sent'
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Session ${live.id} kept Kettu message queued while waking interruptible wait: ${String(error)}`,
      )
      return live.thread.session.queue.some((item) => item.id === itemId) ? 'queued' : 'sent'
    } finally {
      if (steerOnly) live.autoSteering = false
      else live.wakingInterruptible = false
    }
  }

  /** Wakes an active interruptible wait when a workflow handoff prompt is waiting at the front. */
  private async drainInterruptibleWait(live: Live): Promise<void> {
    if (!this.canWakeInterruptible(live)) return
    this.dropStaleKettuPrefix(live)
    const next = live.thread.session.queue[0]
    if (!next || live.kettuQueued.get(next.id)?.wakeInterruptible !== true) return
    await this.wakeQueuedItem(live, next.id, false)
  }

  /** Closes the active reply segment with an `end_turn` marker before idling on background work. */
  private emitWaitingTurnEnd(live: Live, turn: Turn, now: number): void {
    if (turn.settledByWait) return
    turn.settledByWait = true
    const id = this.nextId(live)
    turn.waitingTurnEndId = id
    const currentUsage = live.thread.session.usage
    const used = currentUsage && !currentUsage.pending ? currentUsage.used : undefined
    this.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'turn_end',
          id,
          stopReason: 'end_turn',
          durationMs: Math.max(0, now - turn.segmentStartedAt),
          after: agentEntryBefore(live.thread),
          ...(used ? { used } : {}),
        },
      },
    ])
  }

  /** Updates whether this running turn is idle waiting on background tasks, sub-agents, or timers. */
  private setWaitingBackground(live: Live, waiting: boolean): void {
    if (waiting) {
      if (
        !live.turn ||
        live.turn.ended ||
        live.thread.session.status !== 'running' ||
        this.blockingWaitingCount(live) > 0
      ) {
        return
      }
      this.closeStreamingEntries(live)
    }
    if ((live.thread.session.waitingBackground === true) === waiting) return
    const now = this.now()
    if (waiting) {
      if (live.turn && !live.turn.ended) {
        this.emitWaitingTurnEnd(live, live.turn, now)
        if (live.turn.autoCompact) live.turn.autoCompact = undefined
      }
      this.update(live, {
        waitingBackground: true,
        turnStartedAt: null,
        turnStartUsed: null,
        updatedAt: now,
      })
      this.persist(live)
      this.touch(live.id)
      this.syncRunningSnapshot()
      if (live.pendingInterSession.length > 0) this.scheduleInterSessionDelivery(live, true)
      else void this.drainWaitingQueue(live)
      return
    }
    // While auto-steering a follow-up out of waitingBackground, let `tryAutoSteer` / `steerItem`
    // emit the new user entry and clear `waitingBackground` in the same patch batch so clients
    // never see a running frame before the user message arrives.
    if (live.autoSteering || live.deliveringInterSession) return
    const activeTurn = live.turn !== null && !live.turn.ended
    if (activeTurn && live.turn) {
      live.turn.segmentStartedAt = now
      live.turn.settledByWait = false
      live.turn.waitingTurnEndId = null
      live.turn.hadOutput = false
    }
    this.update(live, {
      waitingBackground: false,
      turnStartedAt: activeTurn ? now : null,
      turnStartUsed: activeTurn ? knownUsed(live.thread.session.usage) : null,
      updatedAt: now,
    })
    this.touch(live.id)
    this.syncRunningSnapshot()
  }

  /**
   * Steers the oldest queued message into a turn that is idle waiting on background work so
   * follow-ups are not trapped behind an open prompt.
   */
  private async drainWaitingQueue(live: Live): Promise<void> {
    if (live.autoSteering || !this.canAutoSteer(live)) return
    const { queue, queuePaused } = live.thread.session
    if (queuePaused || queue.length === 0) return
    // Drop Kettu's own messages that are no longer due, mirroring drainQueue.
    this.dropStaleKettuPrefix(live)
    const next = live.thread.session.queue[0]
    if (!next) return
    if (!isCompactCommand(next.content) && isContextWindowFull(live.thread.session.usage)) {
      if (this.canAutoCompact(live)) {
        live.autoSteering = true
        try {
          const outcome = await this.steerAutoCompact(live)
          if (outcome === 'promptRequired' && canSend(live.thread.session.status)) {
            this.startAutoCompact(live)
          }
        } catch (error) {
          this.settleWedgedOverflowWait(live, error, true)
        } finally {
          live.autoSteering = false
        }
        return
      }
      if (!this.hasRealBackgroundWork(live)) {
        this.settleWedgedOverflowWait(live, null, live.contextOverflowCompactTried)
      } else {
        this.pauseQueue(live)
        this.emitContextOverflowNotice(live, { compactFailed: live.contextOverflowCompactTried })
        this.persist(live)
        this.touch(live.id)
      }
      return
    }
    live.autoSteering = true
    try {
      await this.steerItem(live, next.id)
    } catch (error) {
      if (isContextOverflowError(error)) {
        if (this.canAutoCompact(live)) {
          try {
            const outcome = await this.steerAutoCompact(live)
            if (outcome === 'promptRequired' && canSend(live.thread.session.status)) {
              this.startAutoCompact(live)
            }
          } catch (compactError) {
            this.settleWedgedOverflowWait(live, compactError, true)
          }
        } else {
          this.settleWedgedOverflowWait(live, error, live.contextOverflowCompactTried)
        }
        return
      }
      this.deps.diagnostics.log(
        'warn',
        `Session ${live.id} kept queued message while waiting on background work: ${String(error)}`,
      )
    } finally {
      live.autoSteering = false
    }
  }

  /**
   * Ends streaming on the turn's messages, closes open thoughts and stops unfinished tools, but for
   * the calls of commands that run on past the turn.
   */
  private closeOpenEntries(live: Live): void {
    const now = this.now()
    const patches: Patch[] = []
    const runningOn = callsRunningOn(live.thread.session)
    for (const id of live.thread.order) {
      const entry = live.thread.byId[id]
      if (
        entry?.kind === 'tool' &&
        (entry.status === 'pending' || entry.status === 'in_progress')
      ) {
        if (!runningOn.has(id)) {
          patches.push({ op: 'entry.update', id, changes: { status: 'cancelled' } })
        }
      } else if ((entry?.kind === 'agent' || entry?.kind === 'thought') && entry.streaming) {
        const startedAt = live.scope.thoughts.get(id)
        patches.push({
          op: 'entry.update',
          id,
          changes:
            entry.kind === 'thought' && startedAt !== undefined
              ? { streaming: false, durationMs: Math.max(0, now - startedAt) }
              : { streaming: false },
        })
      }
    }
    live.scope.thoughts.clear()
    if (patches.length > 0) this.emit(live, patches)
  }

  /** Settles the turn; returns its `turn_end` entry's id when one is appended. */
  private finishTurn(
    live: Live,
    turn: Turn,
    stopReason: StopReason | null,
    usage: TurnUsage | null = null,
  ): string | null {
    const first = !turn.ended
    turn.ended = true
    // After the caller sets the session's status, which the plugins read with the summary.
    if (first && this.deps.plugins?.wants('session.turnEnded')) {
      const durationMs = Math.max(0, this.now() - turn.startedAt)
      queueMicrotask(() => {
        // A turn that ended in an error has no stop reason.
        this.tellPlugins(live, 'session.turnEnded', { outcome: stopReason ?? 'error', durationMs })
      })
    }
    for (const ended of turn.ends.splice(0)) ended()
    if (turn.fallback) clearTimeout(turn.fallback)
    turn.fallback = null
    if (live.turn === turn) live.turn = null
    live.sendNext = false
    live.sendNextInterSession = false
    if (turn.attachments.length > 0) void this.deps.attachments?.release(turn.attachments)
    turn.attachments = []
    this.deps.mcp?.turnEnded(live.id)
    this.deps.diagnostics.turnEnded(live.record.agentId, [live.id, live.record.acpSessionId])
    this.reportTurn(live, turn, stopReason)
    // A turn ended by an error has no stop reason; its failure sets the ending.
    if (stopReason) {
      const endedAt = this.now()
      const workedMs = Math.max(0, endedAt - turn.startedAt)
      live.record.lastTurn = { reason: stopReason, endedAt, workedMs }
    }
    this.closeOpenEntries(live)
    live.interruptibleWaits.clear()
    if (live.thread.session.waitingBackground) this.update(live, { waitingBackground: false })
    live.activity.clear()
    this.clearPermissions(live, 'cancelled', true)
    if (first) this.endBotTurn(live)
    this.deps.agents.sessionActivityChanged?.(live.record.agentId)
    const byAgent = live.archiveAfterTurn
    if (byAgent !== null) {
      live.archiveAfterTurn = null
      // Nothing but this turn ran when the agent asked; what runs now, the turn started, and the
      // archive would stop it unseen.
      const left = this.workLeft(live)
      // After the turn's own entries, so the notice and the close come once it has ended. A
      // session being closed or deleted already is left as the user asked.
      if (left && !live.closing) queueMicrotask(() => this.notArchivedNotice(live, byAgent, left))
      else if (!live.closing) {
        // The archive would cancel the next prompt's turn, so it waits for Resume, as after Stop.
        this.pauseQueue(live)
        queueMicrotask(() => {
          void this.archiveByAgent(live.id, byAgent).catch((error: unknown) => {
            this.deps.diagnostics.log(
              'warn',
              `Could not archive session ${live.id}: ${(error as Error).message}`,
            )
          })
        })
      }
    }
    if (!stopReason) return null
    // Background notifications can wake an agent turn that emits nothing and settles normally;
    // omit the redundant `turn_end` entry so empty durations do not stack between replies.
    if (turn.byAgent && stopReason === 'end_turn' && !turn.hadOutput) return null
    // When the prompt settled into background wait, its reply segment already recorded `end_turn`;
    // skip adding a second `end_turn` if the prompt later resolves without new wakeup output.
    if (turn.settledByWait && stopReason === 'end_turn') return null
    const id = this.nextId(live)
    const currentUsage = live.thread.session.usage
    const used = currentUsage && !currentUsage.pending ? currentUsage.used : undefined
    const durationMs = turn.settledByWait ? 0 : Math.max(0, this.now() - turn.segmentStartedAt)
    this.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'turn_end',
          id,
          stopReason,
          durationMs,
          after: agentEntryBefore(live.thread),
          ...(used ? { used } : {}),
          ...(usage ? { usage } : {}),
        },
      },
    ])
    return id
  }

  /**
   * The ending of a turn that failed: `limit` when a used-up window of the agent's holds back the
   * session's model, as a plan refusing the request leaves it.
   */
  private failedTurn(live: Live, message: string, now: number): LastTurn {
    const error = firstLine(message)
    const exitCode = extractExitCode(message)
    const { agentId } = live.record
    const status = this.deps.agents.has(agentId) ? this.deps.agents.status(agentId) : undefined
    const model =
      live.thread.session.config.find((option) => option.category === 'model') ??
      modelOptionForValue(undefined, live.record.model ?? null)
    const limit = reachedLimit(status, model, now)
    if (!limit || !status) {
      return {
        reason: 'failed',
        endedAt: now,
        error,
        ...(exitCode !== undefined ? { exitCode } : {}),
      }
    }
    return {
      reason: 'limit',
      endedAt: now,
      error,
      ...(exitCode !== undefined ? { exitCode } : {}),
      limit: lastTurnLimit(status, limit),
    }
  }

  /**
   * A used-up window was noticed just after a session's turn failed: the window stopped it. Only
   * a failed ending changes, and only while no turn has started since.
   */
  turnLimited(sessionId: string, status: AgentStatus, limit: PlanLimit): void {
    const live = this.live.get(sessionId)
    const record = live?.record ?? this.records.get(sessionId)
    if (!record || record.lastTurn?.reason !== 'failed' || live?.turn) return
    record.lastTurn = { ...record.lastTurn, reason: 'limit', limit: lastTurnLimit(status, limit) }
    this.planContinue(record)
    if (live) this.persist(live)
    else this.saveIndex()
    this.touch(sessionId)
    this.tellStepLimit(record)
  }

  /**
   * Plans to carry the session on when the window that stopped its last turn resets, unless the
   * user turned that off, the window gives no reset, or the session is a subagent's.
   */
  private planContinue(record: SessionRecord): void {
    const turn = record.lastTurn
    if (turn?.reason !== 'limit' || !turn.limit?.resetsAt) return
    if (record.origin === 'subagent' || this.isArchived(record)) return
    if (!this.deps.settings().continueAfterLimit) return
    turn.continuesAt = turn.limit.resetsAt
    this.continueRetries.delete(record.id)
    this.scheduleContinue(record.id, turn.limit.resetsAt + CONTINUE_AFTER_RESET_MS)
  }

  private scheduleContinue(sessionId: string, at: number): void {
    this.clearContinueTimer(sessionId)
    if (this.stopped) return
    const delay = Math.min(Math.max(at - this.now(), 0), 2 ** 31 - 1)
    const timer = setTimeout(() => {
      this.continues.delete(sessionId)
      void this.continueSession(sessionId)
    }, delay)
    timer.unref?.()
    this.continues.set(sessionId, timer)
  }

  private clearContinueTimer(sessionId: string): void {
    const timer = this.continues.get(sessionId)
    if (timer === undefined) return
    clearTimeout(timer)
    this.continues.delete(sessionId)
  }

  /**
   * Carries a session on once the window that stopped its last turn has reset. A window that still
   * holds the model, such as the weekly one behind the 5-hour one, is waited for instead.
   */
  private async continueSession(sessionId: string): Promise<void> {
    const record = this.records.get(sessionId)
    const turn = record?.lastTurn
    if (!record || turn?.reason !== 'limit' || typeof turn.continuesAt !== 'number') return
    if (!this.deps.settings().continueAfterLimit || this.isArchived(record)) {
      this.dropContinue(sessionId)
      return
    }
    const { agentId } = record
    if (!this.deps.agents.has(agentId) || this.deps.agents.isDisabled(agentId)) {
      this.dropContinue(sessionId)
      return
    }
    // Reading the limits costs no model call, and the reading decides whether it can run now.
    await this.deps.agents.refreshLimits(agentId).catch(() => {})
    if (!this.deps.agents.has(agentId)) return
    const page = await this.readPage(record, (store) => store.page(sessionId, null, null, 'refs'))
    const model =
      page?.session.config.find((option) => option.category === 'model') ??
      modelOptionForValue(undefined, record.model ?? null)
    const held = reachedLimit(this.deps.agents.status(agentId), model, this.now())
    if (held) {
      if (held.resetsAt !== null && held.resetsAt > this.now()) {
        this.setContinue(sessionId, held.resetsAt)
        return
      }
      // The reset has passed but the reading has not caught up with it; look again shortly.
      const tried = (this.continueRetries.get(sessionId) ?? 0) + 1
      if (tried <= CONTINUE_RETRIES) {
        this.continueRetries.set(sessionId, tried)
        this.scheduleContinue(sessionId, this.now() + CONTINUE_RETRY_MS)
        return
      }
      this.dropContinue(sessionId)
      return
    }
    let live: Live
    try {
      live = await this.revive(sessionId)
    } catch {
      this.dropContinue(sessionId)
      return
    }
    const current = live.record.lastTurn
    if (current?.reason !== 'limit' || current.continuesAt !== turn.continuesAt) return
    const { status, queue, queuePaused } = live.thread.session
    if (!canSend(status)) {
      this.dropContinue(sessionId)
      return
    }
    // What waited in the queue goes first, such as what the user typed during the wait.
    if (queue.length > 0) {
      if (queuePaused) this.update(live, { queuePaused: false })
      this.drainQueue(live)
      if (live.turn) return
    }
    try {
      await this.sendFromKettu(sessionId, CONTINUE_PROMPT)
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not carry session ${sessionId} on: ${(error as Error).message}`,
      )
      this.dropContinue(sessionId)
    }
  }

  /** Moves a session's continuation to a window that resets later, said to clients. */
  private setContinue(sessionId: string, resetsAt: number): void {
    const live = this.live.get(sessionId)
    const record = live?.record ?? this.records.get(sessionId)
    if (!record?.lastTurn || record.lastTurn.reason !== 'limit') return
    record.lastTurn = { ...record.lastTurn, continuesAt: resetsAt }
    if (live) this.persist(live)
    else this.saveIndex()
    this.touch(sessionId)
    this.continueRetries.delete(sessionId)
    this.scheduleContinue(sessionId, resetsAt + CONTINUE_AFTER_RESET_MS)
    this.tellStepLimit(record)
  }

  /**
   * Stops a session's continuation, leaving the last turn's ending as it was: clients show that
   * it will not carry on by itself.
   */
  private dropContinue(sessionId: string): void {
    this.clearContinueTimer(sessionId)
    this.continueRetries.delete(sessionId)
    const live = this.live.get(sessionId)
    const record = live?.record ?? this.records.get(sessionId)
    if (!record?.lastTurn || record.lastTurn.continuesAt == null) return
    record.lastTurn = { ...record.lastTurn, continuesAt: null }
    if (live) this.persist(live)
    else this.saveIndex()
    this.touch(sessionId)
    this.tellStepLimit(record)
  }

  /** Drops the continuation planned for a session, as its Don't continue line asks. */
  async cancelContinue(sessionId: string): Promise<void> {
    this.assertRegistered(sessionId)
    this.dropContinue(sessionId)
  }

  /** The setting that carries sessions on was turned off: none waits to continue any more. */
  continueSettingChanged(on: boolean): void {
    if (on) return
    let changed = false
    for (const record of this.records.values()) {
      if (record.lastTurn?.continuesAt == null) continue
      record.lastTurn = { ...record.lastTurn, continuesAt: null }
      this.clearContinueTimer(record.id)
      this.continueRetries.delete(record.id)
      const live = this.live.get(record.id)
      if (live) this.persist(live)
      else changed = true
      this.touch(record.id)
      this.tellStepLimit(record)
    }
    if (changed) this.saveIndex()
  }

  /** A session's workflow suggestions changed, which its count of what waits includes. */
  cardsChanged(sessionId: string): void {
    this.touch(sessionId)
  }

  private endTurn(
    live: Live,
    turn: Turn,
    stopReason: StopReason,
    tokens: TokenTotals | null,
    models: ModelTokens[] = [],
  ): void {
    // When `stop_session` cancelled this turn, preserve an explicit cancelled terminal state even
    // if the agent's prompt response raced and resolved with `end_turn`.
    if (turn.suppressReport) stopReason = 'cancelled'
    // The prompt Send now chose goes next, whether the stop landed or the turn finished first.
    const chosen = live.sendNext && (stopReason === 'cancelled' || stopReason === 'end_turn')
    const chosenInterSession =
      live.sendNextInterSession && (stopReason === 'cancelled' || stopReason === 'end_turn')
    const now = this.now()
    const usageModel = usageModelOf(live.thread.session.config)
    const agentStatus = this.deps.agents.has(live.record.agentId)
      ? this.deps.agents.status(live.record.agentId)
      : null
    const subscription = isSubscriptionAccount(
      live.record.agentId,
      agentStatus?.account ?? null,
      agentStatus?.limits ?? null,
    )
    const previewRows = recordRows({
      sessionId: live.id,
      acpSessionId: live.record.acpSessionId,
      agentId: live.record.agentId,
      project: live.record.projectPath,
      turnEntryId: '_',
      at: now,
      tokens,
      models,
      model: usageModel,
    })
    const turnUsage = buildTurnUsage(previewRows, { subscription })
    const turnEntryId = this.finishTurn(live, turn, stopReason, turnUsage)
    const waitingTurnEndId = !turnEntryId ? turn.waitingTurnEndId : null
    if (waitingTurnEndId && turnUsage && live.thread.byId[waitingTurnEndId]?.kind === 'turn_end') {
      this.emit(live, [{ op: 'entry.update', id: waitingTurnEndId, changes: { usage: turnUsage } }])
    }
    const changes: Partial<SessionView> = {
      status: 'ready',
      turnStartedAt: null,
      turnStartUsed: null,
      updatedAt: now,
    }
    const turnTokens = models.length > 0 ? sumModelTokens(models, tokens) : tokens
    if (turnTokens) {
      const usage = live.thread.session.usage
      const pending = usage?.pending === true
      // An agent that reports a turn's tokens only in its response made its last request just
      // before it. A cancelled turn can end long after its last request, as when a command ran.
      const cache = pending
        ? undefined
        : !turn.requested && stopReason !== 'cancelled'
          ? { lastRequestAt: now, ttl: usage?.cache?.ttl ?? null }
          : usage?.cache
      changes.usage = {
        used: usage?.used ?? 0,
        size: usage?.size ?? 0,
        cost: usage?.cost ?? null,
        tokens: addTokenTotals(usage?.tokens ?? null, turnTokens),
        ...(cache ? { cache } : {}),
        ...(pending ? { pending: true } : {}),
      }
    }
    const recordedTurnId = turnEntryId ?? waitingTurnEndId
    if (this.deps.usage && (recordedTurnId || (turnTokens && turnTokens.total > 0))) {
      this.deps.usage.record(
        recordRows({
          sessionId: live.id,
          acpSessionId: live.record.acpSessionId,
          agentId: live.record.agentId,
          project: live.record.projectPath,
          turnEntryId: recordedTurnId ?? `agent-${randomUUID()}`,
          at: now,
          tokens,
          models,
          model: usageModel,
        }),
      )
    }
    const effectiveUsage = changes.usage ?? live.thread.session.usage
    if (stopReason !== 'cancelled' && !effectiveUsage?.pending) {
      const currentSample = turnCacheSample(turn, live.thread.session, tokens, models, now)
      if (currentSample) {
        const account = this.deps.agents.has(live.record.agentId)
          ? (this.deps.agents.status(live.record.agentId).account ?? null)
          : null
        const known = knownExpiry(
          cacheExpiry({ ...live.thread.session, usage: effectiveUsage }, account),
        )
        const cacheTtlMs = known?.ttl ?? effectiveUsage?.cache?.ttl ?? null
        const drop = detectCacheDrop({
          baseline: live.lastCacheSample,
          current: currentSample,
          knownExpiredBeforeSend: turn.cacheCheck.knownExpiredBeforeSend,
          compacted: turn.cacheCheck.compacted,
          expiredMidTurn: turn.cacheCheck.expiredMidTurn,
          requestCount: turn.cacheCheck.requestCount,
          price: currentSample.model ? priceFor(currentSample.model) : null,
          cacheTtlMs,
        })
        live.lastCacheSample = currentSample
        live.compactedSinceBaseline = false
        changes.cacheDrop = drop
      } else {
        changes.cacheDrop = null
      }
    } else if (effectiveUsage?.pending) {
      changes.cacheDrop = null
    }
    this.update(live, changes)
    if (live.thread.session.usage?.cache) this.scheduleCacheRead(live)
    const git = this.deps.git()
    if (git) {
      git.turnEnded(workDir(live.record), live.id)
      live.record.branch = git.currentBranch(workDir(live.record)) ?? live.record.branch
    }
    if (this.inFront(live.id)) live.record.lastViewedAt = now
    else live.unread = true
    if (live.record.branchLeafId !== undefined && (stopReason !== 'cancelled' || turn.hadOutput)) {
      delete live.record.branchLeafId
    }
    const contextFull = isContextWindowFull(effectiveUsage)
    const autoCompact = turn.autoCompact
    const autoCompactFailed =
      autoCompact !== undefined &&
      stopReason === 'end_turn' &&
      (contextFull ||
        this.turnEntries(live, turn).some(
          (entry) => entry.kind === 'compaction' && entry.status === 'failed',
        ))
    if (!autoCompact && stopReason === 'end_turn' && !contextFull) {
      live.contextOverflowCompactTried = false
      live.contextOverflowNoticeShown = false
    } else if (autoCompact && stopReason === 'end_turn' && !autoCompactFailed) {
      live.contextOverflowNoticeShown = false
    }
    const autoCompactContinues =
      autoCompact !== undefined &&
      stopReason === 'end_turn' &&
      !autoCompactFailed &&
      (autoCompact.replay !== undefined ||
        live.pendingInterSession.length > 0 ||
        (live.thread.session.queue.length > 0 &&
          (!live.thread.session.queuePaused || autoCompact.chosen === true)))
    this.persist(live)
    this.touch(live.id)
    if (!autoCompactContinues) {
      const routineTurn =
        this.reportRun(live, {
          stopReason,
          error: null,
          usage: turnTokens ?? null,
          turn,
        }) || this.reportStep(live, turn)
      this.resolveAutoFixTurn(live.id, {
        ok: stopReason === 'end_turn',
        error: stopReason === 'end_turn' ? null : `Turn ended with ${stopReason}`,
      })
      // A run's end notifies as the routine's, once, and a step's as its task's, so its session
      // sends nothing here.
      if (!routineTurn) {
        if (stopReason === 'end_turn' && live.record.origin === 'user' && !live.record.startedBy) {
          this.deps.events.completed(live.id)
        }
        const reply = stopReason === 'end_turn' ? replySummary(live.thread) : null
        const changed = stopReason === 'end_turn' ? changedFiles(live.thread) : 0
        if (live.record.lastTurn && live.record.lastTurn.reason === stopReason) {
          if (changed > 0) live.record.lastTurn.changedFiles = changed
          if (reply) live.record.lastTurn.summary = reply.slice(0, 140)
        }
        const text = reply ?? turnEndText(stopReason)
        const soundScenario: NotificationSoundScenario | undefined =
          live.record.origin === 'bot_main' || live.record.origin === 'bot_work'
            ? 'bot'
            : live.record.origin === 'subagent' ||
                live.record.origin === 'task' ||
                live.record.startedBy !== undefined
              ? 'subtask'
              : undefined
        const attentionMeta =
          changed > 0 || soundScenario
            ? {
                ...(changed > 0 ? { changedFiles: changed } : {}),
                ...(soundScenario ? { soundScenario } : {}),
              }
            : undefined
        this.deps.events.attention(
          live.id,
          'turn-ended',
          stopReason === 'end_turn'
            ? t('attention.done', { title: this.titleOf(live) })
            : this.titleOf(live),
          changed > 0 ? t('attention.withChanges', { text, count: changed }) : text,
          undefined,
          undefined,
          attentionMeta,
        )
      }
    }
    if (autoCompact) {
      if (stopReason !== 'end_turn') {
        this.pauseQueue(live)
        if (
          autoCompact.replay?.entryId &&
          agentAddedNothing(live.thread, autoCompact.replay.entryId)
        ) {
          this.giveBack(live, autoCompact.replay)
        }
        this.persist(live)
        this.touch(live.id)
      } else if (autoCompactFailed) {
        this.pauseQueue(live)
        this.emitContextOverflowNotice(live, {
          compactFailed: true,
          detail: autoCompact.reason,
          noticeId: autoCompact.noticeId,
        })
        if (
          autoCompact.replay?.entryId &&
          agentAddedNothing(live.thread, autoCompact.replay.entryId)
        ) {
          this.giveBack(live, autoCompact.replay)
        }
        this.persist(live)
        this.touch(live.id)
      } else if (autoCompact.replay) {
        const replay = autoCompact.replay
        live.used = true
        live.userTurn = replay.userTurn
        this.startTurn(
          live,
          replay.content,
          this.now(),
          replay.entryId,
          replay.portId,
          replay.interSession,
        )
      } else if (autoCompact.chosenInterSession) {
        if (!this.drainInterSessionSync(live)) this.drainQueue(live, autoCompact.chosen === true)
      } else if (autoCompact.chosen) {
        this.drainQueue(live, true)
      } else {
        if (!this.drainInterSessionSync(live)) this.drainQueue(live, false)
      }
    } else if (contextFull && (stopReason === 'end_turn' || stopReason === 'max_tokens')) {
      const wasManualCompact = isCompactCommand(turn.content)
      const hasInterSession = live.pendingInterSession.length > 0
      const hasQueue =
        live.thread.session.queue.length > 0 && (!live.thread.session.queuePaused || chosen)
      const nextIsCompact =
        !hasInterSession && hasQueue && isCompactCommand(live.thread.session.queue[0]!.content)
      if (nextIsCompact) {
        this.drainQueue(live, chosen)
      } else if (!wasManualCompact && (hasInterSession || hasQueue) && this.canAutoCompact(live)) {
        this.startAutoCompact(live, { chosen, chosenInterSession })
      } else if (hasInterSession || hasQueue || stopReason === 'max_tokens' || wasManualCompact) {
        this.pauseQueue(live)
        this.emitContextOverflowNotice(live, {
          compactFailed: wasManualCompact || live.contextOverflowCompactTried,
        })
        this.persist(live)
        this.touch(live.id)
      }
    } else if (chosenInterSession) {
      if (!this.drainInterSessionSync(live)) this.drainQueue(live, chosen)
    } else if (chosen) {
      this.drainQueue(live, true)
    } else if (stopReason === 'end_turn') {
      if (!this.drainInterSessionSync(live)) this.drainQueue(live, false)
    } else {
      this.pauseQueue(live)
    }
    this.suggestNext(live, turn, stopReason)
    this.followAgentTurn(live)
    // An agent that lists its titles sends none in the thread: the turn's end reads the session's.
    this.maybeReadListedTitle(live, this.userMessages(live) === 1)
    this.checkpoint(live)
    this.refreshContext(live, 0, true)
  }

  /**
   * Coalesces activity reads; a change during a read is followed by another read. Only a session a
   * port shows is read as it changes; any other is read once its turn ends (`owed`), and again
   * when a port shows it.
   */
  private refreshContext(live: Live, delay = 0, owed = false): void {
    if (!this.contextCurrent(live) || !live.connection?.readContext) return
    live.contextDirty = true
    if (owed) live.contextOwed = true
    if (!this.contextWanted(live) || this.contextRuns.has(live.id)) return
    this.scheduleContext(live, delay)
  }

  private contextWanted(live: Live): boolean {
    return live.contextOwed || this.inFront(live.id)
  }

  private contextCurrent(live: Live): boolean {
    return (
      !this.stopped &&
      !live.closing &&
      this.live.get(live.id) === live &&
      live.record.origin !== 'subagent'
    )
  }

  private contextActive(live: Live): boolean {
    const status = live.thread.session.status
    return status === 'running' || status === 'awaiting_permission'
  }

  private scheduleContext(live: Live, delay: number): void {
    if (!this.contextCurrent(live) || !live.connection?.readContext) return
    const due = this.now() + delay
    if (live.contextTimer && live.contextDueAt <= due) return
    if (live.contextTimer) clearTimeout(live.contextTimer)
    live.contextDueAt = due
    live.contextTimer = setTimeout(() => {
      live.contextTimer = null
      if (!this.contextCurrent(live) || !live.connection?.readContext) return
      void this.context(live.id, true).catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `${live.id}: the context could not be read: ${(error as Error).message}`,
        )
      })
    }, delay)
    live.contextTimer.unref?.()
  }

  /** The messages the thread holds, which says whether the turn that ended was the first one. */
  private userMessages(live: Live): number {
    let count = 0
    for (const id of live.thread.order) {
      if (live.thread.byId[id]?.kind === 'user') count++
    }
    return count
  }

  /** Reads the title an agent lists for the session, unless it has a title of its own already. */
  private maybeReadListedTitle(live: Live, afterFirstTurn: boolean): void {
    if (this.stopped || this.live.get(live.id) !== live || live.record.titleSource !== undefined)
      return
    const runtime = this.deps.agents.runtime(live.record.agentId)
    if (!runtime || runtime.init.capabilities.ownTitles !== 'listed') return
    if (!runtime.init.capabilities.listSessions) return
    void this.readListedTitle(live, afterFirstTurn)
  }

  private async readListedTitle(live: Live, retry: boolean): Promise<void> {
    const { agentId, acpSessionId } = live.record
    const projectPath = workDir(live.record)
    const connection = live.connection
    if (!connection) return
    let title: string | null
    try {
      const listed = await connection.listSessions(projectPath, null)
      title = listedTitle(
        listed.sessions.find((item) => item.sessionId === acpSessionId)?.title ?? null,
        firstUserMessage(live.thread),
      )
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `${this.deps.agents.name(agentId)}: could not read the title of session ${live.id}: ${(error as Error).message}`,
      )
      return
    }
    if (this.stopped || this.live.get(live.id) !== live || live.record.titleSource !== undefined)
      return
    if (title !== null) {
      live.record.titleSource = 'agent'
      live.titlePrompt = null
      this.update(live, { title })
      this.persist(live)
      this.touch(live.id)
      this.maybeLocalizeUpstreamTitle(live, title, live.titleLanguage)
      return
    }
    if (!retry) return
    // OpenCode may still be writing it: one more read, while the session stays live.
    live.listedTitleTimer = setTimeout(() => {
      live.listedTitleTimer = null
      this.maybeReadListedTitle(live, false)
    }, this.timings.listedTitleRetryMs)
    live.listedTitleTimer.unref?.()
  }

  /**
   * Reports the first turn of a run's session to the routines manager; true when it was one, so
   * the session sends no ordinary turn notification for it.
   */
  private reportRun(
    live: Live,
    result: {
      stopReason: StopReason | null
      error: { message: string; detail?: string } | null
      usage: TokenTotals | null
      turn: Turn | null
    },
  ): boolean {
    const hooks = this.deps.routine?.current
    if (!hooks || live.record.origin !== 'routine' || live.routineTurnEnded) return false
    live.routineTurnEnded = true
    // A plain object, not an Error: a run's record is written as JSON.
    const error = result.error
      ? {
          message: result.error.message,
          ...(result.error.detail === undefined ? {} : { detail: result.error.detail }),
        }
      : null
    hooks.turnEnded(live.id, {
      stopReason: result.stopReason,
      error,
      output: result.turn ? this.turnAnswer(live, result.turn) : null,
      usage: result.usage,
      changedFiles: result.turn ? this.turnChanges(live, result.turn) : [],
    })
    return true
  }

  private resolveAutoFixTurn(
    sessionId: string,
    outcome: { ok: boolean; error: string | null },
  ): void {
    const timer = this.autoFixTurnTimers.get(sessionId)
    if (timer) {
      clearTimeout(timer)
      this.autoFixTurnTimers.delete(sessionId)
    }
    const resolve = this.autoFixTurnWaits.get(sessionId)
    if (!resolve) return
    this.autoFixTurnWaits.delete(sessionId)
    resolve(outcome)
  }

  hasActiveWritesInProject(projectPath: string): boolean {
    const targetKey = pathKey(projectPath, this.deps.platform)
    for (const live of this.live.values()) {
      if (!live.turn) continue
      if (pathKey(workDir(live.record), this.deps.platform) === targetKey) {
        return true
      }
    }
    return false
  }

  /**
   * Starts a headless workspace-scoped session for PR AutoFix and awaits its first turn outcome.
   */
  async runAutoFixTurn(params: {
    agentId: AgentId
    projectPath: string
    title: string
    prompt: string
    signal?: AbortSignal
    timeoutMs?: number
  }): Promise<{ ok: boolean; sessionId: string | null; error: string | null }> {
    const { agents, projects } = this.deps
    if (this.stopped || params.signal?.aborted) {
      return { ok: false, sessionId: null, error: 'AutoFix run cancelled' }
    }
    if (!agents.has(params.agentId)) {
      return { ok: false, sessionId: null, error: t('agent.unknown', { agent: params.agentId }) }
    }
    agents.assertEnabled(params.agentId)
    const projectPath = await projects.resolveDirectory(params.projectPath)
    if (this.stopped || params.signal?.aborted) {
      return { ok: false, sessionId: null, error: 'AutoFix run cancelled' }
    }
    const now = this.now()
    const record: SessionRecord = {
      id: randomUUID(),
      agentId: params.agentId,
      acpSessionId: '',
      projectPath,
      title: params.title,
      titleSource: 'given',
      createdAt: now,
      updatedAt: now,
      lastViewedAt: now,
      parentId: null,
      origin: 'task',
      description: null,
      branch: null,
    }
    const live = this.makeLive(record, false, 'starting')
    live.unread = false
    live.used = true
    live.routineScope = STEP_SCOPE
    live.routineMode = askingModeForScope(params.agentId, STEP_SCOPE.level)
    live.startedMode =
      live.routineMode === null
        ? { starter: null, wanted: null, scope: 'cross-scope', ceiling: null }
        : null
    const content: UserContent[] = [{ type: 'text', text: params.prompt }]
    const entryId = this.addPrompt(live, content, now, undefined, undefined, undefined, true)
    live.first = { content, entryId, kettu: true }
    this.touch(live.id)

    this.autoFixSessions.add(live.id)
    const waitTurn = new Promise<{ ok: boolean; error: string | null }>((resolve) => {
      this.autoFixTurnWaits.set(live.id, resolve)
    })

    const timeoutMs = params.timeoutMs ?? 10 * 60_000
    const timeoutTimer = setTimeout(() => {
      live.closing = true
      this.resolveAutoFixTurn(live.id, { ok: false, error: 'AutoFix agent turn timed out' })
      void this.cancel(live.id).catch(() => {})
    }, timeoutMs)
    timeoutTimer.unref?.()
    this.autoFixTurnTimers.set(live.id, timeoutTimer)

    const onAbort = (): void => {
      live.closing = true
      this.resolveAutoFixTurn(live.id, { ok: false, error: 'AutoFix run cancelled' })
      void this.cancel(live.id).catch(() => {})
    }
    params.signal?.addEventListener('abort', onAbort, { once: true })

    try {
      if (params.signal?.aborted) {
        live.closing = true
        return { ok: false, sessionId: live.id, error: 'AutoFix run cancelled' }
      }
      let earlyOutcome: { ok: boolean; error: string | null } | null = null
      try {
        earlyOutcome = await Promise.race([this.startNew(live).then(() => null), waitTurn])
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.resolveAutoFixTurn(live.id, { ok: false, error: message })
        return {
          ok: false,
          sessionId: live.id,
          error: message,
        }
      }
      if (earlyOutcome !== null) {
        return { ...earlyOutcome, sessionId: live.id }
      }

      const active = this.live.get(live.id)
      if (
        this.stopped ||
        params.signal?.aborted ||
        !active ||
        active.thread.session.queuePaused ||
        !active.turn
      ) {
        const reason = params.signal?.aborted
          ? 'AutoFix run cancelled'
          : 'AutoFix session could not start turn'
        this.resolveAutoFixTurn(live.id, { ok: false, error: reason })
        if (active?.turn) {
          void this.cancel(live.id).catch(() => {})
        }
      }

      const outcome = await waitTurn
      return { ...outcome, sessionId: live.id }
    } finally {
      params.signal?.removeEventListener('abort', onAbort)
      this.autoFixSessions.delete(live.id)
      const timer = this.autoFixTurnTimers.get(live.id)
      if (timer) {
        clearTimeout(timer)
        this.autoFixTurnTimers.delete(live.id)
      }
      this.autoFixTurnWaits.delete(live.id)
      if (!this.stopped) {
        if (this.live.has(live.id)) {
          await this.closeAll([live.record], false).catch(() => {})
        }
        if (this.has(live.id)) {
          this.forget(live.id)
          this.saveIndex()
          this.removeThreads([live.id])
        }
      }
    }
  }

  /** Tells the task engine a step's turn ended; true for a step's session, which stays quiet. */
  private reportStep(live: Live, turn?: Turn | null): boolean {
    if (live.record.origin !== 'task') return false
    const output = turn ? this.turnAnswer(live, turn) : null
    this.deps.task?.current?.turnEnded(live.id, {
      byUser: live.userTurn,
      limit: stepLimit(live.record),
      ...(output !== null ? { output } : {}),
      ...(live.stepStructuredReport ? { structuredReport: true } : {}),
    })
    return true
  }

  /** Tells the task engine how a step session's last turn stands against a plan limit now. */
  private tellStepLimit(record: SessionRecord): void {
    if (record.origin !== 'task') return
    this.deps.task?.current?.turnLimit(record.id, stepLimit(record))
  }

  /** The entries of a turn, after the user entry that opened it. */
  private turnEntries(live: Live, turn: Turn): ThreadEntry[] {
    const order = live.thread.order
    const at = turn.entryId ? order.indexOf(turn.entryId) : -1
    const entries: ThreadEntry[] = []
    for (const id of order.slice(at + 1)) {
      const entry = live.thread.byId[id]
      if (entry) entries.push(entry)
    }
    return entries
  }

  /** The turn's answer: its agent messages, joined as the thread folds them. */
  private turnAnswer(live: Live, turn: Turn): string | null {
    const parts = this.turnEntries(live, turn).flatMap((entry) =>
      entry.kind === 'agent' && entry.markdown.trim() !== '' ? [entry.markdown] : [],
    )
    return parts.length > 0 ? parts.join('\n\n') : null
  }

  /** The paths a turn's edits touched, relative to the project when they lie inside it. */
  private turnChanges(live: Live, turn: Turn): string[] {
    const api = this.deps.platform === 'win32' ? path.win32 : path.posix
    const root = workDir(live.record)
    const paths = new Set<string>()
    for (const entry of this.turnEntries(live, turn)) {
      if (
        entry.kind !== 'tool' ||
        (entry.toolKind !== 'edit' && entry.toolKind !== 'delete' && entry.toolKind !== 'move')
      ) {
        continue
      }
      for (const location of entry.locations) {
        const relative = api.relative(root, location.path)
        paths.add(relative.startsWith('..') ? location.path : relative)
      }
    }
    return [...paths]
  }

  private failTurn(
    live: Live,
    turn: Turn,
    error: unknown,
    options: { forceContextOverflow?: boolean; compactFailed?: boolean } = {},
  ): void {
    const mapped = agentError(error)
    const closed = mapped.code === 'agent_unavailable'
    if (closed && turn.cancelRequested) {
      // The user had stopped it before the agent exited, so it ends stopped, as on the exit event,
      // and a prompt Send now chose waits first in the paused queue.
      live.connection = null
      this.syncIdleRelease()
      live.sendNext = false
      live.sendNextInterSession = false
      this.endTurn(live, turn, 'cancelled', null)
      return
    }
    const authRequired = mapped.code === 'auth_required'
    const autoCompact = turn.autoCompact
    const contextOverflow =
      !authRequired &&
      !closed &&
      !isOutOfCredit(mapped) &&
      !turn.cancelRequested &&
      (options.forceContextOverflow === true ||
        autoCompact !== undefined ||
        isContextOverflowError(mapped) ||
        isContextOverflowError(error))
    if (
      contextOverflow &&
      !autoCompact &&
      !options.forceContextOverflow &&
      !isCompactCommand(turn.content) &&
      this.canAutoCompact(live)
    ) {
      const nothingAdded = agentAddedNothing(live.thread, turn.entryId)
      const replay =
        nothingAdded && turn.content.length > 0
          ? {
              content: turn.content,
              written: turn.written,
              entryId: turn.entryId,
              portId: turn.portId,
              interSession: turn.interSession,
              userTurn: live.userTurn,
            }
          : undefined
      if (replay) turn.attachments = []
      this.finishTurn(live, turn, null)
      const existingNoticeId = error instanceof AgentRequestError ? error.noticeId : null
      const reuseNotice =
        existingNoticeId !== null && live.thread.byId[existingNoticeId]?.kind === 'notice'
      if (reuseNotice) {
        this.emit(live, [
          {
            op: 'entry.update',
            id: existingNoticeId,
            changes: {
              severity: 'info',
              title: t('notice.contextOverflow.title'),
              description: t('notice.contextOverflow.compacting'),
            },
          },
        ])
      }
      this.startAutoCompact(live, {
        replay,
        noticeId: reuseNotice ? existingNoticeId : null,
        reason: mapped.message,
      })
      return
    }
    // Sign-in and credit have Retry, which sends the message again.
    const givenBack =
      !authRequired &&
      !isOutOfCredit(mapped) &&
      !turn.cancelRequested &&
      agentAddedNothing(live.thread, turn.entryId)
    if (givenBack) turn.attachments = []
    this.finishTurn(live, turn, null)
    const now = this.now()
    const agentName = this.deps.agents.name(live.record.agentId)
    const rawError = error instanceof Error ? error.message : undefined
    const cutNotice = closed
      ? stoppedNotice(agentName, this.exitDetailOf(live.record.agentId, null, rawError))
      : null
    const failureText = cutNotice
      ? cutNotice.description
        ? `${cutNotice.title}: ${cutNotice.description}`
        : cutNotice.title
      : mapped.message
    live.record.lastTurn = this.failedTurn(live, failureText, now)
    this.planContinue(live.record)
    const existingNoticeId =
      (error instanceof AgentRequestError ? error.noticeId : null) ?? autoCompact?.noticeId ?? null
    const reuseNotice =
      existingNoticeId !== null && live.thread.byId[existingNoticeId]?.kind === 'notice'
    const noticeId = reuseNotice ? existingNoticeId : this.nextId(live)
    if (authRequired) live.signInNotices.push(noticeId)
    live.cutNoticeId = closed ? noticeId : null
    if (contextOverflow) live.contextOverflowNoticeShown = true
    const noticeDetails = authRequired
      ? {
          title: t('notice.signInNeeded', {
            agent: agentName,
          }),
          description: mapped.message,
        }
      : cutNotice
        ? cutNotice
        : isOutOfCredit(mapped)
          ? outOfCreditNotice(agentName, live.thread.session.config, mapped.message)
          : contextOverflow
            ? contextOverflowNotice(agentName, {
                compactSupported: this.agentSupportsCompact(live),
                compactFailed:
                  options.compactFailed === true ||
                  autoCompact !== undefined ||
                  isCompactCommand(turn.content) ||
                  live.contextOverflowCompactTried,
                detail: mapped.message,
                retryable: !turn.byAgent && !autoCompact && !options.forceContextOverflow,
              })
            : {
                title: t('notice.turnFailed'),
                description: mapped.message,
                // A turn of a message has Retry, which sends it again; the agent's own has none.
                ...(turn.byAgent ? {} : { cause: 'turn_failed' as const }),
              }
    this.emit(live, [
      reuseNotice
        ? {
            op: 'entry.update',
            id: noticeId,
            changes: {
              severity: 'error',
              ...noticeDetails,
            },
          }
        : {
            op: 'entry.add',
            entry: {
              kind: 'notice',
              id: noticeId,
              severity: 'error',
              ...noticeDetails,
              after: agentEntryBefore(live.thread),
            },
          },
    ])
    if (authRequired) {
      // A turn the agent started has no message to send again; Retry reopens the session.
      live.failure = turn.byAgent
        ? null
        : {
            action: 'prompt',
            content: turn.content,
            entryId: turn.entryId,
            ...(turn.interSession ? { interSession: true } : {}),
          }
      this.deps.agents.authRequired(live.record.agentId)
      this.update(live, {
        status: 'auth_required',
        turnStartedAt: null,
        turnStartUsed: null,
        updatedAt: now,
      })
    } else if (closed) {
      // The agent's exit, which follows, closes the session; a send before it attaches anew.
      live.connection = null
      this.syncIdleRelease()
      this.update(live, {
        status: 'ready',
        turnStartedAt: null,
        turnStartUsed: null,
        updatedAt: now,
      })
    } else {
      this.update(live, {
        status: 'ready',
        turnStartedAt: null,
        turnStartUsed: null,
        updatedAt: now,
        error: { message: mapped.message },
      })
    }
    this.pauseQueue(live)
    this.persist(live)
    this.touch(live.id)
    if (givenBack) this.giveBack(live, turn)
    else if (
      autoCompact?.replay?.entryId &&
      agentAddedNothing(live.thread, autoCompact.replay.entryId)
    ) {
      this.giveBack(live, autoCompact.replay)
    }
    const runError = cutNotice
      ? {
          message: cutNotice.title,
          ...(cutNotice.description ? { detail: cutNotice.description } : {}),
        }
      : mapped
    const routineTurn =
      this.reportRun(live, {
        stopReason: null,
        error: runError,
        usage: null,
        turn,
      }) || this.reportStep(live, turn)
    this.resolveAutoFixTurn(live.id, { ok: false, error: runError.message })
    if (!routineTurn) {
      this.deps.events.attention(
        live.id,
        'error',
        this.titleOf(live),
        cutNotice?.description ?? cutNotice?.title ?? mapped.message,
      )
    }
    this.followAgentTurn(live)
    this.checkpoint(live)
    this.refreshContext(live, 0, true)
  }

  /**
   * Keeps a failed turn's message for its session's composer, with the attachments whose records
   * the host still holds; a retried message's were released when it first went.
   */
  private giveBack(live: Live, turn: Pick<Turn, 'entryId' | 'written' | 'portId'>): void {
    // Only what the user wrote goes back to a composer: never Kettu's own message, a card's answer
    // or another session's message.
    if (turn.entryId === null) return
    const sent = live.thread.byId[turn.entryId]
    if (sent?.kind === 'user' && (sent.kettu || sent.approval || sent.from)) return
    const held = new Set(this.deps.attachments?.held(attachmentIds(turn.written)) ?? [])
    const content = turn.written.filter(
      (item) =>
        item.type !== 'ref' || item.ref.kind !== 'attachment' || held.has(item.ref.attachment.id),
    )
    // The sender takes it back while it is there; once it has gone, whoever asks next.
    const sender = turn.portId !== null && this.deps.portOpen(turn.portId) ? turn.portId : null
    this.returned.push({
      sessionId: live.id,
      content,
      at: this.now(),
      ...(sender === null ? {} : { portId: sender }),
    })
    this.saveReturned()
    this.deps.events.returned(live.id, sender === null ? undefined : [sender])
  }

  /** The session could not attach for the turn: it fails as a start does, and Retry sends again. */
  private failConnect(live: Live, turn: Turn, error: unknown): void {
    this.finishTurn(live, turn, null)
    this.update(live, { turnStartedAt: null, turnStartUsed: null })
    this.pauseQueue(live)
    const failure = this.failStart(live, error, {
      action: 'prompt',
      content: turn.content,
      entryId: turn.entryId,
      ...(turn.interSession ? { interSession: true } : {}),
    })
    live.record.lastTurn = this.failedTurn(live, failure.message, this.now())
    this.planContinue(live.record)
    this.touch(live.id)
    this.reportRun(live, { stopReason: null, error: failure, usage: null, turn })
    this.persist(live)
    this.checkpoint(live)
  }

  // Edit from a message: the turns from it leave the thread at once and are set aside, kept on
  // disk, until the next message cuts the agent's own session there and drops them, or Put back
  // returns them.

  /**
   * Takes the turns from `entryId` on out of the thread and hands back the message for the
   * composer, its attachments as new records; `draft` is what the composer held, for Put back.
   * What runs stops first, as for an agent switch: the turn, its subagents and background work.
   */
  async rewind(
    sessionId: string,
    entryId: string,
    draft: UserContent[],
  ): Promise<{ content: UserContent[] }> {
    this.assertRegistered(sessionId)
    const record = this.recordOf(sessionId)
    if (record.origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.noPrompt'))
    }
    if (this.isArchived(record)) throw new HostError('restricted', t('rewind.archived'))
    const live = await this.revive(sessionId)
    if (live.prepared || live.first || live.heldFirst || live.rewinding || live.switchingBranch) {
      throw new HostError('busy', t('rewind.starting'))
    }
    const agent = this.deps.agents.name(live.record.agentId)
    if (!this.deps.agents.status(live.record.agentId).capabilities.rewind) {
      throw new HostError('restricted', t('rewind.unsupported', { agent }))
    }
    if (live.record.noRewind) throw new HostError('restricted', t('rewind.olderThread'))
    const editable = (): boolean => {
      const at = live.thread.order.indexOf(entryId)
      return at >= 0 && canEditAt(live.thread, at)
    }
    if (!editable()) throw new HostError('restricted', t('rewind.notEligible'))
    await this.stopForRewind(live)
    const { status } = live.thread.session
    if (status === 'starting' || status === 'auth_required') throw busyError(status)
    if (!editable()) throw new HostError('restricted', t('rewind.notEligible'))
    const entry = live.thread.byId[entryId] as Extract<ThreadEntry, { kind: 'user' }>
    const at = live.thread.order.indexOf(entryId)
    const point: RewindPoint = {
      ref: entry.agentRef ?? null,
      text: promptLine(entry.content),
      occurrence: promptOccurrence(live.thread, at),
    }
    const suffixAt = (): PositionedEntry[] =>
      live.thread.order.slice(at).flatMap((id) => {
        const item = live.thread.byId[id]
        const pos = live.positions.get(id)
        return item && pos !== undefined ? [{ pos, entry: item }] : []
      })
    const previewAside = suffixAt()
    const priorBefore = live.record.rewound
    const priorCutBefore = live.setAside?.[0]?.pos
    const afterPriorBefore =
      priorBefore !== undefined &&
      priorCutBefore !== undefined &&
      previewAside[0] !== undefined &&
      previewAside[0].pos >= priorCutBefore
    // When rewinding an entry added after an already-pending cut (e.g. a failed send while
    // rewound), keep the earlier staged cut instead of trying to stage an unsent prompt.
    if (!afterPriorBefore) {
      await this.stageRewind(
        live,
        point,
        previewAside.map(({ entry: item }) => item),
      )
    }
    const content = await this.composerCopy(live, entry.content)
    const aside = suffixAt()
    const prior = live.record.rewound
    const priorCutPos = live.setAside?.[0]?.pos
    const afterPrior =
      prior !== undefined &&
      priorCutPos !== undefined &&
      aside[0] !== undefined &&
      aside[0].pos >= priorCutPos
    const carried = live.record.carried
    const carry =
      carried && aside.some((item) => item.entry.id === carried.entryId)
        ? carried.carry
        : prior?.carry
    // Put back restores the ending, not a continuation planned before the edit.
    const lastTurn = prior ? prior.lastTurn : live.record.lastTurn
    const stowed = lastTurn ? { ...lastTurn } : undefined
    if (stowed) delete stowed.continuesAt
    const currentUsage = live.thread.session.usage
    live.record.rewound = {
      entryId: afterPrior ? prior.entryId : entryId,
      turns: turnsFrom(live.thread, at) + (prior?.turns ?? 0),
      draft: prior?.draft ?? draft,
      used: prior ? prior.used : currentUsage && !currentUsage.pending ? currentUsage.used : null,
      point: afterPrior ? prior.point : point,
      ...(carry ? { carry } : {}),
      ...(stowed ? { lastTurn: stowed } : {}),
    }
    delete live.record.lastTurn
    this.clearContinueTimer(live.id)
    this.continueRetries.delete(live.id)
    live.setAside = [...aside, ...(live.setAside ?? [])].sort((a, b) => a.pos - b.pos)
    live.setAsideDirty = true
    if (aside[0]) live.cutAt = Math.min(live.cutAt ?? aside[0].pos, aside[0].pos)
    live.failure = null
    this.emit(live, [{ op: 'thread.truncate', id: entryId }])
    const used = usedAtEnd(live.thread)
    const usage = live.thread.session.usage
    const nextUsage =
      usage && used !== null
        ? {
            used,
            size: usage.size,
            cost: usage.cost,
            tokens: usage.tokens,
            ...(usage.cache ? { cache: usage.cache } : {}),
          }
        : null
    if (nextUsage) live.usageVersion++
    live.lastBreakdown = null
    live.contextRevision++
    this.stopSuggesting(live.id)
    this.update(live, {
      ...(live.thread.session.status === 'failed' ? { status: 'closed' } : {}),
      rewound: { turns: live.record.rewound.turns },
      ...(nextUsage ? { usage: nextUsage } : {}),
      ...(live.thread.session.suggestion ? { suggestion: null } : {}),
      context: undefined,
      error: null,
      updatedAt: this.now(),
    })
    this.persist(live)
    this.touch(live.id)
    this.checkpoint(live)
    this.deps.diagnostics.event(live.record.agentId, 'session rewound', live.id)
    return { content }
  }

  /** Stops what runs in a session an edit goes back in: its turn, subagents and its agent's session. */
  private async stopForRewind(live: Live): Promise<void> {
    this.pauseQueue(live)
    const turn = live.turn
    if (turn && !turn.ended) {
      const ended = new Promise<void>((resolve) => turn.ends.push(resolve))
      await this.cancel(live.id)
      await ended
    }
    this.clearPermissions(live, 'cancelled')
    await this.closeAll(this.descendants(live.id, 'subagent'), true)
    await this.letGo(live)
    if (live.detaching) await live.detaching.catch(() => {})
    if (live.thread.session.status === 'ready') this.update(live, { status: 'closed' })
  }

  /**
   * The message an edit gives back, with each attachment as a record of its own: the thread's
   * copy goes once the next message is sent. A file or folder is added again from where it is;
   * one that is no longer there is left out.
   */
  private async composerCopy(live: Live, content: readonly UserContent[]): Promise<UserContent[]> {
    const out: UserContent[] = []
    let images = 0
    for (const item of content) {
      if (item.type === 'text') {
        out.push(item)
        continue
      }
      const copy = await this.attachmentCopy(live, item.ref, () => ++images).catch(
        (error: unknown) => {
          this.deps.diagnostics.log(
            'warn',
            `Could not give back an attachment of session ${live.id}: ${(error as Error).message}`,
          )
          return null
        },
      )
      if (copy) out.push({ type: 'ref', ref: { kind: 'attachment', attachment: copy } })
    }
    return out
  }

  private async attachmentCopy(
    live: Live,
    ref: ContentRef,
    nextImage: () => number,
  ): Promise<Attachment | null> {
    const store = this.deps.attachments
    if (!store) return null
    const bytes = async (hash: string | null): Promise<ArrayBuffer | null> => {
      const stored = hash ? await this.storedBlob(live.id, hash) : null
      return stored ? new Uint8Array(stored.data).slice().buffer : null
    }
    if (ref.kind === 'image') {
      const data =
        'data' in ref
          ? new Uint8Array(Buffer.from(ref.data, 'base64')).buffer
          : await bytes(ref.blob)
      if (!data) return null
      const name = t('content.image', { number: nextImage() })
      return store.add({ bytes: data, mimeType: ref.mimeType, name }, null)
    }
    if (ref.kind !== 'attachment') return null
    const { attachment } = ref
    // Not sent, as a message held back before it went: its record is still the one it names.
    if (!attachment.sent) return store.held([attachment.id]).length > 0 ? attachment : null
    if (attachment.blob) {
      const data = await bytes(attachment.blob)
      if (data) {
        const mimeType = attachment.mimeType ?? 'application/octet-stream'
        return store.add({ bytes: data, mimeType, name: attachment.name }, attachment.thumb)
      }
    }
    if (!attachment.uri) return null
    const kind = attachment.type === 'folder' ? 'folder' : 'file'
    return store.addPath(fileURLToPath(attachment.uri), kind, attachment.thumb)
  }

  /**
   * Put back: the turns an edit set aside return where they were, with the context and the last
   * turn's ending they had; what the composer held before is handed back.
   */
  async putBack(sessionId: string): Promise<{ draft: UserContent[] }> {
    this.assertRegistered(sessionId)
    const live = await this.revive(sessionId)
    const rewound = live.record.rewound
    const aside = live.setAside
    if (!rewound || !aside) throw new HostError('restricted', t('rewind.nothing'))
    if (live.rewinding || live.switchingBranch || (live.turn && !live.turn.ended)) {
      throw busyError(live.thread.session.status)
    }
    await this.unstageRewind(live)
    if (live.record.rewound !== rewound || live.setAside !== aside) {
      throw new HostError('restricted', t('rewind.nothing'))
    }
    const from = aside[0]?.pos ?? live.nextPos
    // Entries added since, as a notice, follow the returned ones as they followed the cut.
    const later = live.thread.order.flatMap((id) => {
      const entry = live.thread.byId[id]
      const pos = live.positions.get(id)
      return entry && pos !== undefined && pos > from ? [{ pos, entry }] : []
    })
    if (later[0]) this.emit(live, [{ op: 'thread.truncate', id: later[0].entry.id }])
    const back = [...aside, ...later].sort((a, b) => a.pos - b.pos)
    for (const { pos, entry } of back) live.positions.set(entry.id, pos)
    this.emit(
      live,
      back.map(({ entry }): Patch => ({ op: 'entry.add', entry })),
    )
    live.cutAt = Math.min(live.cutAt ?? from, from)
    live.setAside = null
    live.setAsideDirty = true
    delete live.record.rewound
    if (rewound.lastTurn) live.record.lastTurn = rewound.lastTurn
    const usage = live.thread.session.usage
    const nextUsage =
      usage && rewound.used !== null
        ? {
            used: rewound.used,
            size: usage.size,
            cost: usage.cost,
            tokens: usage.tokens,
            ...(usage.cache ? { cache: usage.cache } : {}),
          }
        : null
    if (nextUsage) live.usageVersion++
    live.lastBreakdown = null
    live.contextRevision++
    this.update(live, {
      rewound: null,
      ...(nextUsage ? { usage: nextUsage } : {}),
      context: undefined,
      updatedAt: this.now(),
    })
    this.persist(live)
    this.touch(live.id)
    this.checkpoint(live)
    const held = new Set(this.deps.attachments?.held(attachmentIds(rewound.draft)) ?? [])
    const draft = rewound.draft.filter(
      (item) =>
        item.type !== 'ref' || item.ref.kind !== 'attachment' || held.has(item.ref.attachment.id),
    )
    return { draft }
  }

  /**
   * An agent whose cut takes back the files stages it as the edit goes back, so the files go back
   * with the turns; when that fails nothing has changed.
   */
  private async stageRewind(
    live: Live,
    point: RewindPoint,
    suffix: readonly ThreadEntry[],
  ): Promise<void> {
    const connection = await this.fileRewinder(live)
    if (!connection) return
    try {
      await connection.stageRewind!(live.record.acpSessionId, await this.cwdOf(live), point)
    } catch (error) {
      // A trailing turn that failed before reaching the agent has no agent history or file edits.
      if (
        error instanceof RewindPointMissingError &&
        suffix.length > 0 &&
        !hasAgentOutput(suffix) &&
        !live.record.rewound
      ) {
        return
      }
      throw agentError(error)
    }
  }

  /** Put back clears what the edit staged, so the files it took back return with the turns. */
  private async unstageRewind(live: Live): Promise<void> {
    const connection = await this.fileRewinder(live)
    if (!connection) return
    try {
      await connection.unstageRewind!(live.record.acpSessionId, await this.cwdOf(live))
    } catch (error) {
      throw agentError(error)
    }
  }

  /** The connection of an agent whose cut takes back the files, for a session it holds. */
  private async fileRewinder(live: Live): Promise<AgentConnection | null> {
    const { record } = live
    if (record.acpSessionId === '') return null
    if (!this.deps.agents.status(record.agentId).capabilities.rewindFiles) return null
    const runtime = await this.deps.agents.ensureReady(record.agentId)
    const { connection } = runtime
    if (
      !runtime.init.capabilities.rewindFiles ||
      !connection.stageRewind ||
      !connection.unstageRewind
    ) {
      const agent = this.deps.agents.name(record.agentId)
      throw new HostError('restricted', t('rewind.unsupported', { agent }))
    }
    return connection
  }

  /** Cuts the agent's own session where an edit went back to, once, before anything else reaches it. */
  private applyRewind(live: Live): Promise<void> {
    if (!live.record.rewound) return Promise.resolve()
    live.rewinding ??= this.cutAgentSession(live).finally(() => {
      live.rewinding = null
      this.refreshRelease(live)
    })
    return live.rewinding
  }

  /**
   * The agent's session is cut before the edited message, the same one or a new one carrying on
   * with what came before; only then are the set-aside entries dropped. A cut that fails leaves
   * everything as it was, for Put back or another try.
   */
  private async cutAgentSession(live: Live): Promise<void> {
    const { record } = live
    const rewound = record.rewound
    if (!rewound) return
    const agent = this.deps.agents.name(record.agentId)
    let from = record.acpSessionId
    let cut: RewoundSession = { sessionId: from }
    if (from !== '') {
      const runtime = await this.deps.agents.ensureReady(record.agentId)
      const { connection } = runtime
      if (!runtime.init.capabilities.rewind || !connection.rewindSession) {
        throw new HostError('restricted', t('rewind.unsupported', { agent }))
      }
      if (connection.rewindsOpen) {
        await this.connect(live)
        from = record.acpSessionId
        cut = { sessionId: from }
      }
      if (from !== '') {
        try {
          cut = await connection.rewindSession(
            from,
            await this.cwdOf(live),
            rewound.point,
            record.customTitle ?? live.thread.session.title,
          )
        } catch (error) {
          const asideEntries = (live.setAside ?? []).map(({ entry }) => entry)
          // Cutting before the very first prompt always starts from a fresh empty session, so a
          // missing transcript (e.g. a first turn cancelled or hung before flushing) can cut cleanly.
          const currentAt = live.turn?.entryId ? live.thread.order.indexOf(live.turn.entryId) : -1
          const priorIds =
            currentAt >= 0 ? live.thread.order.slice(0, currentAt) : live.thread.order
          const hasPriorTurns = priorIds.some((id) => live.thread.byId[id]?.kind === 'user')
          if (error instanceof RewindPointMissingError && !hasPriorTurns) {
            cut = { sessionId: '' }
          } else if (
            // Only treat a missing rewind point as "agent is already before this cut" when the
            // set-aside suffix has no agent-recorded output (e.g. a trailing turn that failed before
            // entering the agent's own history).
            error instanceof RewindPointMissingError &&
            asideEntries.length > 0 &&
            !hasAgentOutput(asideEntries)
          ) {
            cut = { sessionId: from }
          } else {
            const mapped = agentError(error)
            throw new HostError(
              mapped.code,
              t('rewind.failed', { reason: mapped.message }),
              mapped.data,
            )
          }
        }
      }
    }
    if (live.record !== record || record.rewound !== rewound) return
    const aside = new Set((live.setAside ?? []).map(({ entry }) => entry.id))
    if (record.memorySentAt && aside.has(record.memorySentAt)) {
      delete record.memorySentTo
      delete record.memorySentAt
    }
    if (cut.sessionId !== from) {
      await this.letGo(live)
      record.acpSessionId = cut.sessionId
      delete record.branchLeafId
      // The copy keeps what the session was started with, as its system prompt.
      if (cut.sessionId === '') {
        delete record.systemPromptSentTo
        delete record.memorySentTo
        delete record.suggestRoute
      } else {
        if (record.systemPromptSentTo === from) record.systemPromptSentTo = cut.sessionId
        if (record.memorySentTo === from) record.memorySentTo = cut.sessionId
      }
      const renamed = Object.entries(cut.refs ?? {})
      const refs = new Map(renamed)
      const patches = live.thread.order.flatMap((id): Patch[] => {
        const entry = live.thread.byId[id]
        const ref = entry?.kind === 'user' && entry.agentRef ? refs.get(entry.agentRef) : undefined
        return ref ? [{ op: 'entry.update', id, changes: { agentRef: ref } }] : []
      })
      if (patches.length > 0) this.emit(live, patches)
      this.update(live, {
        acpSessionId: cut.sessionId || null,
        ...(live.thread.session.status === 'ready' ? { status: 'closed' } : {}),
      })
    }
    if (rewound.carry) record.carry = rewound.carry
    delete record.rewound
    live.setAside = null
    live.setAsideDirty = true
    live.lastCacheSample = null
    live.compactedSinceBaseline = false
    live.contextOverflowCompactTried = false
    live.contextOverflowNoticeShown = false
    this.update(live, { rewound: null, cacheDrop: null })
    this.save(live)
    // A session cut to nothing gets its new one as the turn attaches, which writes it whole.
    if (record.acpSessionId) this.checkpoint(live)
    this.deps.diagnostics.event(record.agentId, 'session cut for an edit', live.id)
  }

  // Native session branches (Pi): browse and switch between branches inside the same session ID.

  /** Reads the native branch tree of a session, whether currently live or closed on disk. */
  async branches(sessionId: string): Promise<SessionBranchesResult> {
    this.assertRegistered(sessionId)
    const record = this.recordOf(sessionId)
    if (record.origin === 'subagent') {
      throw new HostError('restricted', t('branch.subagent'))
    }
    const agent = this.deps.agents.name(record.agentId)
    if (!this.deps.agents.status(record.agentId).capabilities.branches) {
      throw new HostError('restricted', t('branch.unsupported', { agent }))
    }
    if (record.acpSessionId === '') {
      return { activeLeafId: null, branchCount: 0, hasBranches: false, nodes: [] }
    }
    const runtime = await this.deps.agents.ensureReady(record.agentId)
    const { connection } = runtime
    if (!runtime.init.capabilities.branches || !connection.listBranches) {
      throw new HostError('restricted', t('branch.unsupported', { agent }))
    }
    try {
      return await connection.listBranches(
        record.acpSessionId,
        workDir(record),
        record.branchLeafId,
      )
    } catch (error) {
      throw agentError(error)
    }
  }

  /**
   * Switches a session's active native branch to `branchId`, rebuilds Kettu's thread history from
   * the newly active root-to-leaf path, persists the selection for future reopen/reconnect, and
   * broadcasts the updated thread to all connected clients. Strictly blocked while running or busy.
   */
  async switchBranch(sessionId: string, branchId: string): Promise<SessionBranchesResult> {
    this.assertRegistered(sessionId)
    const record = this.recordOf(sessionId)
    if (record.origin === 'subagent') {
      throw new HostError('restricted', t('branch.subagent'))
    }
    if (this.isArchived(record)) {
      throw new HostError('restricted', t('branch.archived'))
    }
    const agent = this.deps.agents.name(record.agentId)
    if (!this.deps.agents.status(record.agentId).capabilities.branches) {
      throw new HostError('restricted', t('branch.unsupported', { agent }))
    }
    const live = await this.revive(sessionId)
    if (live.switchingBranch) {
      throw new HostError('busy', t('branch.switching'))
    }
    if (live.prepared || live.first || live.heldFirst || live.rewinding) {
      throw new HostError('busy', t('branch.starting'))
    }
    if (live.record.rewound) {
      throw new HostError('restricted', t('branch.rewound'))
    }
    const status = live.thread.session.status
    if (
      (live.turn && !live.turn.ended) ||
      status === 'running' ||
      status === 'awaiting_permission' ||
      status === 'starting' ||
      live.permissions.size > 0
    ) {
      throw new HostError('busy', t('branch.running'))
    }
    if (status === 'auth_required') throw busyError(status)
    if (live.record.acpSessionId === '') {
      throw new HostError('restricted', t('branch.starting'))
    }

    live.switchingBranch = true
    let resetStarted = false
    let keptOrigins: StoredOrigin[] = []
    try {
      const runtime = await this.deps.agents.ensureReady(live.record.agentId)
      const { connection } = runtime
      if (!runtime.init.capabilities.branches || !connection.switchBranch) {
        throw new HostError('restricted', t('branch.unsupported', { agent }))
      }
      const cwd = await this.cwdOf(live)
      const attach = await this.attachOptions(live.id, live.record, runtime)
      keptOrigins = await this.keptOrigins(live.id)
      if (live.connection !== connection) this.attach(live, connection)
      const { setup, branches } = await connection.switchBranch(
        live.record.acpSessionId,
        cwd,
        branchId,
        attach,
        () => {
          resetStarted = true
          // Drop prior replay keeper so Kettu-only entries from the previous branch are not grafted
          // onto the newly active branch.
          live.keeper = null
          live.replayPlanItems = null
          this.update(live, { lastRequest: null })
          this.prepareReplay(live, connection)
        },
      )
      this.finishReplay(live, true, keptOrigins)
      this.opened(live, setup.config)
      live.record.branchLeafId = branches.activeLeafId
      delete live.record.lastTurn
      delete live.record.memorySentTo
      delete live.record.memorySentAt
      live.lastCacheSample = null
      live.compactedSinceBaseline = false
      live.contextOverflowCompactTried = false
      live.contextOverflowNoticeShown = false
      live.lastBreakdown = null
      live.failure = null
      this.stopSuggesting(live.id)
      this.update(live, {
        status: 'ready',
        error: null,
        suggestion: null,
        cacheDrop: null,
        context: undefined,
        updatedAt: this.now(),
      })
      this.flushPatches(live)
      this.persist(live)
      this.touch(live.id)
      this.checkpoint(live)
      this.deps.diagnostics.event(live.record.agentId, 'session branch switched', live.id)
      return branches
    } catch (error) {
      if (resetStarted) this.finishReplay(live, false, keptOrigins)
      if (error instanceof HostError) throw error
      const mapped = agentError(error)
      throw new HostError(mapped.code, t('branch.failed', { reason: mapped.message }), mapped.data)
    } finally {
      live.switchingBranch = false
      this.refreshRelease(live)
    }
  }

  /** An agent that cannot cut every session it has says which, as for an older Codex thread. */
  private checkRewind(live: Live, connection: AgentConnection): void {
    const { record } = live
    const id = record.acpSessionId
    if (!connection.canRewind || record.noRewind || id === '' || record.origin === 'subagent') {
      return
    }
    void this.cwdOf(live)
      .then((cwd) => connection.canRewind!(id, cwd))
      .then(
        (can) => {
          if (can || record.acpSessionId !== id || this.live.get(live.id) !== live) return
          record.noRewind = true
          this.persist(live)
          this.update(live, { noRewind: true })
        },
        (error: unknown) => {
          this.deps.diagnostics.log(
            'warn',
            `Could not ask whether session ${live.id} can be cut: ${(error as Error).message}`,
          )
        },
      )
  }

  async cancel(sessionId: string): Promise<void> {
    const live = this.live.get(sessionId)
    // Nothing runs in a session that is not live.
    if (!live) return void this.recordOf(sessionId)
    if (live.record.origin === 'subagent') {
      if (!live.thread.session.subagent?.canCancel) {
        throw new HostError('restricted', t('session.subagent.noCancel'))
      }
      this.clearPermissions(live, 'cancelled')
      await live.connection?.cancel(live.record.acpSessionId).catch((error: unknown) => {
        throw agentError(error)
      })
      this.touch(live.id)
      return
    }
    const turn = live.turn
    if (!turn || turn.ended || turn.cancelRequested) return
    turn.cancelRequested = true
    // Exclude user-cancelled turns from the persisted running snapshot immediately.
    this.syncRunningSnapshot()
    if (!live.connection) {
      // Still attaching: the prompt never reached the agent.
      this.endTurn(live, turn, 'cancelled', null)
      return
    }
    // Arm the fallback timer before awaiting connection.cancel(): an unresponsive agent process
    // (such as a wedged Claude CLI that never answers `interrupt`) would otherwise block cancel()
    // indefinitely and prevent subsequent Stop attempts from taking effect.
    const ended = new Promise<void>((resolve) => turn.ends.push(resolve))
    turn.fallback = setTimeout(() => {
      if (turn.ended) return
      this.emit(live, [
        {
          op: 'entry.add',
          entry: {
            kind: 'notice',
            id: this.nextId(live),
            severity: 'warning',
            title: t('notice.cancelUnconfirmed.title', {
              agent: this.deps.agents.name(live.record.agentId),
            }),
            description: t('notice.cancelUnconfirmed.description', {
              seconds: String(Math.round(this.timings.cancelFallbackMs / 1000)),
            }),
            after: agentEntryBefore(live.thread),
          },
        },
      ])
      const runtime = this.deps.agents.runtime(live.record.agentId)
      if (live.connection && runtime?.init.capabilities.closeSession && this.canReopen(live)) {
        // Tear down the unresponsive session so the next turn reopens a clean process instead of
        // remaining wedged with `turnRunning`.
        void this.detachStale(live)
      } else {
        // The agent may still report the stopped prompt's usage long after the turn is over.
        live.unansweredCancel = turn
      }
      this.endTurn(live, turn, 'cancelled', null)
    }, this.timings.cancelFallbackMs)
    const cancelling = live.connection.cancel(live.record.acpSessionId)
    // Suppress unhandled rejection if fallback closes the query and aborts an in-flight interrupt.
    void cancelling.catch(() => {})
    try {
      await Promise.race([cancelling, ended])
    } catch (error) {
      if (turn.ended) return
      if (turn.fallback) clearTimeout(turn.fallback)
      turn.fallback = null
      turn.cancelRequested = false
      throw agentError(error)
    }
    if (turn.ended) return
    // The protocol requires pending requests of a cancelled turn to be answered `cancelled`.
    this.clearPermissions(live, 'cancelled', true)
    if (live.thread.session.status === 'awaiting_permission')
      this.update(live, { status: 'running' })
    this.touch(live.id)
  }

  /** The agent's background work ended with its process: its tasks are gone from the list. */
  private endBackground(live: Live): void {
    this.endCallsRunningOn(live)
    live.background = false
    live.backgroundListed = false
    live.scheduled = 0
    if (live.thread.session.background?.length || live.thread.session.waitingBackground) {
      this.update(live, {
        ...(live.thread.session.background?.length ? { background: [] } : {}),
        ...(live.thread.session.waitingBackground ? { waitingBackground: false } : {}),
      })
    }
    this.showStillRunning(live)
    this.deps.agents.sessionActivityChanged?.(live.record.agentId)
  }

  /** Ephemeral extension UI belongs to the live agent process and clears on teardown. */
  private clearExtensionUi(live: Live): void {
    if (live.thread.session.extensionUi) {
      this.update(live, { extensionUi: null })
    }
  }

  /** Clears stale pending config-switch badges once the underlying connection has been detached. */
  private clearPendingConfig(live: Live): void {
    const config = live.thread.session.config
    if (!config.some((option) => option.pending !== undefined)) return
    this.update(live, {
      config: config.map((option) => {
        if (option.pending === undefined) return option
        const rest = { ...option }
        delete rest.pending
        return rest
      }),
    })
  }

  /** The commands that ran on past their turn in their calls stop with the agent's session. */
  private endCallsRunningOn(live: Live): void {
    const running = callsRunningOn(live.thread.session)
    if (running.size === 0) return
    const patches: Patch[] = []
    for (const id of running) {
      const entry = live.thread.byId[id]
      if (
        entry?.kind === 'tool' &&
        (entry.status === 'pending' || entry.status === 'in_progress')
      ) {
        patches.push({ op: 'entry.update', id, changes: { status: 'cancelled' } })
      }
    }
    if (patches.length > 0) this.emit(live, patches)
    const now = this.now()
    this.update(live, {
      background: (live.thread.session.background ?? []).map((task) =>
        task.entryId !== undefined && running.has(task.entryId)
          ? { ...task, status: 'stopped', endedAt: now }
          : task,
      ),
    })
  }

  /** 查找会话当前连接及指定的后台任务记录（不再将停止能力与输出读取强绑定）。 */
  private backgroundTask(
    sessionId: string,
    taskId: string,
  ): { live: Live; connection: AgentConnection; task: BackgroundTaskView } {
    const live = this.live.get(sessionId)
    if (!live?.connection) throw new HostError('busy', t('session.openFirst'))
    const { connection } = live
    const tasks = live.thread.session.background
    if (tasks === undefined) {
      throw new HostError(
        'restricted',
        t('session.noBackgroundTasks', { agent: this.deps.agents.name(live.record.agentId) }),
      )
    }
    const task = tasks.find((item) => item.id === taskId)
    if (!task) throw new HostError('not_found', t('session.noBackgroundTask'))
    return { live, connection, task }
  }

  /** Stops a background task the session lists as running. */
  async stopTask(sessionId: string, taskId: string): Promise<void> {
    const { live, connection, task } = this.backgroundTask(sessionId, taskId)
    if (task.status !== 'running') throw new HostError('conflict', t('session.backgroundTaskEnded'))
    const agent = this.deps.agents.name(live.record.agentId)
    const capability = backgroundTaskStopCapability(task)
    if (capability === 'none') {
      throw new HostError('restricted', t('session.backgroundTaskNotStoppable', { agent }))
    }
    if (capability === 'ask_agent') {
      const promptText =
        connection.cancelTaskPrompt?.(live.record.acpSessionId, taskId) ??
        defaultCancelTaskPrompt(task)
      await this.sendFromKettu(
        sessionId,
        promptText,
        () =>
          this.live
            .get(sessionId)
            ?.thread.session.background?.some(
              (item) => item.id === taskId && item.status === 'running',
            ) === true,
        { wakeInterruptible: true },
      )
      return
    }
    if (!connection.stopTask) {
      throw new HostError('restricted', t('session.backgroundTaskNotStoppable', { agent }))
    }
    try {
      await connection.stopTask(live.record.acpSessionId, taskId)
    } catch (error) {
      throw agentError(error)
    }
  }

  /** The end of the output of a background task the session lists, running or ended. */
  async taskOutput(
    sessionId: string,
    taskId: string,
  ): Promise<{ output: string; truncated: boolean }> {
    const { live, connection, task } = this.backgroundTask(sessionId, taskId)
    if (!connection.taskOutput || !backgroundTaskOutputReadable(task)) {
      throw new HostError(
        'restricted',
        t('session.noBackgroundTaskOutput', { agent: this.deps.agents.name(live.record.agentId) }),
      )
    }
    try {
      return await connection.taskOutput(live.record.acpSessionId, taskId)
    } catch (error) {
      throw agentError(error)
    }
  }

  // Next-message suggestions.

  /**
   * The next-message tool's call: kept for when the running turn ends normally; false when the
   * session gives no suggestion by the tool now.
   */
  noteSuggestion(sessionId: string, message: string): boolean {
    const live = this.live.get(sessionId)
    if (!live?.turn || !this.deps.settings().promptSuggestions || echoesInternalPrompt(message)) {
      return false
    }
    const runtime = this.deps.agents.runtime(live.record.agentId)
    if (this.suggestionRouteOf(live.record, runtime) !== 'tool') return false
    live.turn.suggestion = message
    return true
  }

  /** Content-free counters for Antigravity hidden-marker suggestion outcomes. */
  get markerSuggestionCounts(): Readonly<Record<MarkerSuggestStatus, number>> {
    return { ...this.markerSuggestCounts }
  }

  /** Records a content-free marker suggestion diagnostic outcome (`hit` / `miss` / `malformed`). */
  private recordMarkerSuggestMetric(live: Live, status: MarkerSuggestStatus): void {
    this.markerSuggestCounts[status]++
    const { hit, miss, malformed } = this.markerSuggestCounts
    this.deps.diagnostics.log(
      'info',
      `Next-message marker ${status} for ${live.id} (hit=${hit} miss=${miss} malformed=${malformed})`,
    )
  }

  /**
   * Gives the next-message suggestion once a turn ended normally, for an agent without prompt
   * suggestions of its own: the one its tool or hidden marker kept, or one asked of a fork.
   */
  private suggestNext(live: Live, turn: Turn, stopReason: StopReason): void {
    // A queued message that went on is the next one already.
    if (this.stopped || stopReason !== 'end_turn' || live.turn || live.closing) return
    if (!this.deps.settings().promptSuggestions || planModeOn(live.thread.session.config)) return
    const route = this.suggestionRouteOf(live.record, this.deps.agents.runtime(live.record.agentId))
    if (route === 'tool') {
      if (turn.suggestion !== null) this.update(live, { suggestion: turn.suggestion })
      return
    }
    if (route === 'marker') {
      const outcome = turn.markerSuggestion
      if (outcome) {
        this.recordMarkerSuggestMetric(live, outcome.status)
        if (outcome.text !== null) this.update(live, { suggestion: outcome.text })
      }
      return
    }
    // A fork is a request of its own, which a plan near its limit is better kept for.
    if ((route === 'codex' || route === 'fork') && !this.nearPlanLimit(live)) {
      void this.suggestByFork(live, route)
    }
  }

  /** Whether a window that holds back the session's model is 90% used or more. */
  private nearPlanLimit(live: Live): boolean {
    const { agentId } = live.record
    if (!this.deps.agents.has(agentId)) return false
    const now = this.now()
    const model =
      live.thread.session.config.find((option) => option.category === 'model') ??
      modelOptionForValue(undefined, live.record.model ?? null)
    return limitsForModel(this.deps.agents.status(agentId).limits, model).some(
      (limit) =>
        !limit.extraUsage &&
        limitLevel(limit) === 'bad' &&
        (limit.resetsAt === null || limit.resetsAt > now),
    )
  }

  /** Asks a fork of the session, the way its side questions go, what the user sends next. */
  private async suggestByFork(live: Live, route: 'codex' | 'fork'): Promise<void> {
    this.stopSuggesting(live.id)
    // A background suggestion never attaches a closed session or wakes a stopped agent.
    if (
      this.stopped ||
      live.closing ||
      live.turn ||
      !live.connection ||
      this.live.get(live.id) !== live
    ) {
      return
    }
    const runtime = this.deps.agents.runtime(live.record.agentId)
    if (!runtime || runtime.connection !== live.connection || runtime.connection.isClosed) return
    const controller = new AbortController()
    this.suggestRuns.set(live.id, controller)
    const ask = { question: SUGGEST_QUESTION, history: [] }
    const events: SideAnswerEvents = { text: () => {}, step: () => {} }
    try {
      const result =
        route === 'codex'
          ? await this.sideOwn(
              live,
              'codex',
              ask,
              events,
              AbortSignal.any([controller.signal, AbortSignal.timeout(SUGGEST_TIMEOUT_MS)]),
              { attach: false, runtime },
            )
          : await this.sideFork(live, ask, events, controller.signal, {
              attach: false,
              runtime,
              timeoutMs: SUGGEST_TIMEOUT_MS,
              logLevel: 'info',
            })
      this.recordSuggestUsage(live, result)
      if (controller.signal.aborted || live.turn || this.live.get(live.id) !== live) return
      const text = result.synthetic ? null : suggestionText(result.text)
      if (text && this.deps.settings().promptSuggestions) this.update(live, { suggestion: text })
    } catch (error) {
      if (!controller.signal.aborted) {
        this.deps.diagnostics.log(
          'info',
          `No next-message suggestion from a fork of ${live.id}: ${logText(error)}`,
        )
      }
    } finally {
      if (this.suggestRuns.get(live.id) === controller) this.suggestRuns.delete(live.id)
    }
  }

  private recordSuggestUsage(live: Live, result: SideAnswer): void {
    if (!result.tokens || !this.deps.usage) return
    this.deps.usage.record(
      recordRows({
        sessionId: live.id,
        acpSessionId: live.record.acpSessionId,
        agentId: live.record.agentId,
        project: live.record.projectPath,
        turnEntryId: `suggest-${randomUUID()}`,
        at: this.now(),
        tokens: result.tokens,
        models: result.model ? [{ model: result.model, tokens: result.tokens }] : [],
        model: result.model ?? null,
      }),
    )
  }

  /** Stops the fork asked for the session's suggestion; true when one was running. */
  private stopSuggesting(sessionId: string): boolean {
    const run = this.suggestRuns.get(sessionId)
    if (!run) return false
    this.suggestRuns.delete(sessionId)
    run.abort()
    return true
  }

  // Side questions.

  /** How the agent answers side questions, by what it is known to do. */
  private sideRouteOf(agentId: AgentId): SideChatRoute {
    if (!this.deps.agents.has(agentId)) return 'none'
    const capabilities = this.deps.agents.status(agentId).capabilities
    return sideRouteWith(agentId, capabilities)
  }

  /** The session's side chat; null for a subagent, which has none. */
  private sideOf(live: Live): SideChatView | null {
    if (live.record.origin === 'subagent') return null
    return (
      live.thread.session.sideChat ?? {
        route: this.sideRouteOf(live.record.agentId),
        answerAgent: null,
        entries: [],
      }
    )
  }

  private setSide(live: Live, side: SideChatView): void {
    this.update(live, { sideChat: { ...side, route: this.sideRouteOf(live.record.agentId) } })
  }

  private sideEntry(live: Live, entryId: string): SideChatEntry | null {
    return this.sideOf(live)?.entries.find((entry) => entry.id === entryId) ?? null
  }

  /** Changes one side question; nothing once a clear took it away. */
  private patchSideEntry(live: Live, entryId: string, changes: Partial<SideChatEntry>): void {
    const side = this.sideOf(live)
    if (!side?.entries.some((entry) => entry.id === entryId)) return
    const entries = side.entries.map((entry) =>
      entry.id === entryId ? { ...entry, ...changes } : entry,
    )
    this.setSide(live, { ...side, entries })
  }

  /**
   * Asks a side question and answers it beside the session: the request returns once it is
   * asked, the answer arrives in `sideChat` patches. `agentId` picks the agent that answers for a
   * session whose own agent cannot, and the session keeps it.
   */
  async sideAsk(
    sessionId: string,
    question: string,
    quote: string | null,
    agentId: AgentId | null,
  ): Promise<void> {
    const record = this.recordOf(sessionId)
    if (record.origin === 'subagent') throw new HostError('restricted', t('session.side.subagent'))
    if (record.archivedAt !== undefined) {
      throw new HostError('restricted', t('session.side.archived'))
    }
    if (this.sideRuns.has(sessionId)) throw new HostError('busy', t('session.side.busy'))
    const own = this.sideRouteOf(record.agentId)
    const borrowed = agentId !== null && agentId !== record.agentId
    if (borrowed && !this.sideAgents(sessionId).some((agent) => agent.agentId === agentId)) {
      throw new HostError(
        'agent_unavailable',
        t('session.side.cannotAnswer', { agent: this.deps.agents.name(agentId) }),
      )
    }
    const live = await this.revive(sessionId)
    // Another request may have started one while the session came back.
    if (this.sideRuns.has(sessionId)) throw new HostError('busy', t('session.side.busy'))
    // The side question sees the conversation as the thread shows it, cut where an edit went.
    if (live.record.rewound) {
      await this.applyRewind(live).catch((error: unknown) => {
        throw agentError(error)
      })
    }
    const side = this.sideOf(live)!
    const answerAgent = borrowed ? agentId : side.answerAgent
    const answering = borrowed || own === 'none' ? answerAgent : record.agentId
    if (answering === null) {
      throw new HostError(
        'agent_unavailable',
        t('session.side.pickAgent', { agent: this.deps.agents.name(record.agentId) }),
      )
    }
    this.deps.agents.assertEnabled(answering)
    const route = answering === record.agentId && own !== 'none' ? own : 'hidden'
    const entry: SideChatEntry = {
      id: randomUUID(),
      question,
      quote,
      agentId: answering,
      route,
      status: 'answering',
      answer: '',
      steps: [],
      saw:
        route === 'hidden' ? null : ownSaw(route, null, compactedTurns(threadEntries(live.thread))),
      error: null,
      askedAt: this.now(),
      answeredAt: null,
    }
    this.sideCleared.delete(sessionId)
    const entries = [...side.entries, entry].slice(-SIDE_ENTRIES)
    this.setSide(live, { ...side, answerAgent, entries })
    const controller = new AbortController()
    this.sideRuns.set(sessionId, controller)
    void this.answerSide(live, entry, controller.signal).finally(() => {
      if (this.sideRuns.get(sessionId) === controller) this.sideRuns.delete(sessionId)
      this.refreshRelease(live)
    })
  }

  private async answerSide(live: Live, entry: SideChatEntry, signal: AbortSignal): Promise<void> {
    const earlier = (this.sideOf(live)?.entries ?? []).filter((item) => item.id !== entry.id)
    const ask = {
      question: questionText(entry.question, entry.quote),
      history: sideHistory(earlier),
    }
    let shown = ''
    let timer: ReturnType<typeof setTimeout> | null = null
    const showText = (): void => {
      timer = null
      this.patchSideEntry(live, entry.id, { answer: cutAnswer(shown) })
    }
    const events: SideAnswerEvents = {
      text: (answer) => {
        shown = answer
        timer ??= setTimeout(showText, SIDE_TEXT_MS)
      },
      step: (step) => {
        const steps = this.sideEntry(live, entry.id)?.steps
        if (steps && steps.length < SIDE_STEPS) {
          this.patchSideEntry(live, entry.id, { steps: [...steps, step] })
        }
      },
    }
    const ended = (changes: Partial<SideChatEntry>): void => {
      if (timer) clearTimeout(timer)
      this.patchSideEntry(live, entry.id, { ...changes, answeredAt: this.now() })
      // An answer that ends out of sight leaves the session unread; a stopped or cleared one
      // has nothing to show.
      if (
        changes.status !== 'stopped' &&
        this.sideEntry(live, entry.id) &&
        !this.inFront(live.id)
      ) {
        this.markUnread(live.id, true)
      }
    }
    try {
      const result = await this.sideAnswer(live, entry, ask, events, signal)
      if (signal.aborted) {
        ended({ status: 'stopped', answer: cutAnswer(shown) })
      } else if (result.synthetic || result.text.trim() === '') {
        const agent = this.deps.agents.name(entry.agentId)
        ended({ status: 'failed', answer: '', error: t('session.side.noAnswer', { agent }) })
      } else {
        ended({ status: 'answered', answer: cutAnswer(result.text), error: null })
        this.recordSideUsage(live, entry, result)
      }
    } catch (error) {
      if (signal.aborted) {
        ended({ status: 'stopped', answer: cutAnswer(shown) })
        return
      }
      ended({ status: 'failed', error: agentError(error).message })
      this.deps.diagnostics.log('warn', `The side question of ${live.id} failed: ${logText(error)}`)
    }
  }

  /**
   * Answers the agent's own way where it has one, then in a fork of the session, else in a hidden
   * session given a text copy; the first that cannot says why the question moved on.
   */
  private async sideAnswer(
    live: Live,
    entry: SideChatEntry,
    ask: Pick<SideQuestion, 'question' | 'history'>,
    events: SideAnswerEvents,
    signal: AbortSignal,
  ): Promise<SideAnswer> {
    let fellBackFrom: SideChatSaw['fellBackFrom'] = null
    for (const way of await this.sideWays(live, entry)) {
      try {
        if (way !== entry.route) {
          this.patchSideEntry(live, entry.id, {
            route: way,
            saw: ownSaw(way, fellBackFrom, compactedTurns(threadEntries(live.thread))),
          })
        }
        return way === 'fork'
          ? await this.sideFork(live, ask, events, signal)
          : await this.sideOwn(live, way, ask, events, signal)
      } catch (error) {
        if (!(error instanceof SideQuestionUnsupported)) throw error
        this.deps.diagnostics.log(
          'info',
          `The side question of ${live.id} cannot go ${way}: ${error.message}`,
        )
        fellBackFrom ??= way
      }
    }
    this.patchSideEntry(live, entry.id, { route: 'hidden', saw: null })
    return this.sideHidden(live, entry, ask, events, signal, fellBackFrom)
  }

  /** The agent's own ways to answer, best first; none for an agent given a text copy. */
  private async sideWays(
    live: Live,
    entry: SideChatEntry,
  ): Promise<('claude' | 'codex' | 'fork')[]> {
    if (entry.route === 'claude') return ['claude', 'fork']
    if (entry.route === 'codex') return ['codex']
    if (entry.route === 'fork') return ['fork']
    // An agent not known yet to fork may turn out to when it runs.
    if (entry.agentId !== live.record.agentId || sideRoute(entry.agentId) !== 'hidden') return []
    const runtime = await this.deps.agents.ensureReady(entry.agentId)
    return runtime.init.capabilities.forkSession ? ['fork'] : []
  }

  private async sideOwn(
    live: Live,
    route: 'claude' | 'codex',
    ask: Pick<SideQuestion, 'question' | 'history'>,
    events: SideAnswerEvents,
    signal: AbortSignal,
    options?: { attach?: boolean; runtime?: AgentRuntime },
  ): Promise<SideAnswer> {
    let runtime: AgentRuntime
    if (options?.attach === false) {
      const active = options.runtime ?? this.deps.agents.runtime(live.record.agentId)
      if (!active || active.connection.isClosed) throw new SideQuestionUnsupported()
      runtime = active
    } else {
      // A closed session attaches first, as a message would make it.
      try {
        await this.attachClosed(live)
      } catch (error) {
        throw agentError(error)
      }
      runtime = await this.deps.agents.ensureReady(live.record.agentId)
    }
    const { connection } = runtime
    if (!connection.sideQuestion) throw new SideQuestionUnsupported()
    // A fork of Codex's thread keeps the session's tools so that its prompt starts as the
    // session's and reads its cache.
    const attach =
      route === 'codex' ? await this.attachOptions(live.id, live.record, runtime) : undefined
    return connection.sideQuestion(
      live.record.acpSessionId,
      { ...ask, ...(attach ? { options: attach } : {}) },
      events,
      signal,
    )
  }

  /** Answers in a fork of the session that the agent makes and Kettu removes after. */
  private async sideFork(
    live: Live,
    ask: Pick<SideQuestion, 'question' | 'history'>,
    events: SideAnswerEvents,
    signal: AbortSignal,
    options?: {
      attach?: boolean
      runtime?: AgentRuntime
      timeoutMs?: number
      logLevel?: 'info' | 'warn'
    },
  ): Promise<SideAnswer> {
    let runtime: AgentRuntime
    if (options?.attach === false) {
      const active = options.runtime ?? this.deps.agents.runtime(live.record.agentId)
      if (!active || active.connection.isClosed) throw new SideQuestionUnsupported()
      runtime = active
    } else {
      // Not every agent forks a session it does not have open, so a closed one attaches first.
      try {
        await this.attachClosed(live)
      } catch (error) {
        throw agentError(error)
      }
      runtime = await this.deps.agents.ensureReady(live.record.agentId)
    }
    if (!runtime.init.capabilities.forkSession) throw new SideQuestionUnsupported()
    const { connection } = runtime
    const text = await answerFork(runtime, {
      // The session's folder: an agent forks a session only where it was made.
      open: (openSignal) =>
        connection.forkSession(live.record.acpSessionId, workDir(live.record), {
          hidden: 'side',
          ...(openSignal ? { signal: openSignal } : {}),
        }),
      model: modelOf(live.thread.session.config),
      prompt: forkPrompt(ask),
      signal,
      text: events.text,
      log: (message) => this.deps.diagnostics.log(options?.logLevel ?? 'warn', message),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    })
    return { text, synthetic: false }
  }

  private async sideHidden(
    live: Live,
    entry: SideChatEntry,
    ask: Pick<SideQuestion, 'question' | 'history'>,
    events: SideAnswerEvents,
    signal: AbortSignal,
    fellBackFrom: SideChatSaw['fellBackFrom'],
  ): Promise<SideAnswer> {
    const runtime = await this.deps.agents.ensureReady(entry.agentId)
    // The session's own window only counts when its own agent answers.
    const own = entry.agentId === live.record.agentId
    const carried = sideContext(threadEntries(live.thread), {
      firstAgent: this.firstAgentOf(live.record),
      agentName: (agentId) => this.deps.agents.name(agentId),
      ...(own && live.thread.session.usage?.size ? { window: live.thread.session.usage.size } : {}),
    })
    this.patchSideEntry(live, entry.id, {
      saw: copySaw(carried, fellBackFrom, compactedTurns(threadEntries(live.thread))),
    })
    // Kettu's own folder, never the project's: an agent without permissions could change it.
    await mkdir(this.deps.reportsDir, { recursive: true })
    const text = await answerHidden(runtime, {
      dir: this.deps.reportsDir,
      prompt: hiddenPrompt(carried?.text ?? null, ask),
      model: own ? modelOf(live.thread.session.config) : null,
      signal,
      text: events.text,
      log: (message) => this.deps.diagnostics.log('warn', message),
    })
    return { text, synthetic: false }
  }

  private recordSideUsage(live: Live, entry: SideChatEntry, result: SideAnswer): void {
    if (!result.tokens || !this.deps.usage) return
    this.deps.usage.record(
      recordRows({
        sessionId: live.id,
        acpSessionId: live.record.acpSessionId,
        agentId: entry.agentId,
        project: live.record.projectPath,
        turnEntryId: `side-${entry.id}`,
        at: this.now(),
        tokens: result.tokens,
        models: result.model ? [{ model: result.model, tokens: result.tokens }] : [],
        model: result.model ?? null,
      }),
    )
  }

  /** Stops the side question being answered; its question stays, marked stopped. */
  sideStop(sessionId: string): void {
    this.recordOf(sessionId)
    this.sideRuns.get(sessionId)?.abort()
  }

  /** Empties the side chat, or with `undo` puts back what the last clear emptied. */
  async sideClear(sessionId: string, undo: boolean): Promise<void> {
    const record = this.recordOf(sessionId)
    if (record.origin === 'subagent') return
    if (!undo) this.sideRuns.get(sessionId)?.abort()
    const live = await this.revive(sessionId)
    const side = this.sideOf(live)!
    if (undo) {
      const cleared = this.sideCleared.get(sessionId)
      if (!cleared) return
      this.sideCleared.delete(sessionId)
      this.setSide(live, { ...side, entries: [...cleared, ...side.entries].slice(-SIDE_ENTRIES) })
      return
    }
    if (side.entries.length === 0) return
    this.sideCleared.set(
      sessionId,
      side.entries.map((entry) =>
        entry.status === 'answering' ? { ...entry, status: 'stopped' } : entry,
      ),
    )
    this.setSide(live, { ...side, entries: [] })
  }

  /** The agents of this host that can answer side questions for the session's agent. */
  sideAgents(sessionId: string): SideChatAgent[] {
    const record = this.recordOf(sessionId)
    return this.lightAgents().filter((agent) => agent.agentId !== record.agentId)
  }

  /**
   * The agents that may ask a prompt in a hidden session for others: on, added and installed, and
   * able to remove such a session without a trace. Side questions and lightweight tasks take them.
   */
  lightAgents(): LightAgent[] {
    return this.deps.agents
      .ids()
      .filter(
        (agentId) =>
          !this.deps.agents.isDisabled(agentId) &&
          answersForOthers(agentId) &&
          this.sideUsable(agentId),
      )
      .map((agentId) => ({ agentId, name: this.deps.agents.name(agentId) }))
  }

  /** An agent the user has and can start: added, installed and shown, not a catalog entry. */
  private sideUsable(agentId: AgentId): boolean {
    const status = this.deps.agents.status(agentId)
    return (
      status.registered !== false &&
      !status.uninstalled &&
      !status.hidden &&
      !UNUSABLE_STATES.has(status.state)
    )
  }

  /** Stops what the sessions' side questions run and drops what is kept for them. */
  private endSide(ids: readonly string[], forget: boolean): void {
    for (const id of ids) {
      this.sideRuns.get(id)?.abort()
      if (forget) this.sideCleared.delete(id)
    }
  }

  // Permissions.

  /** The `allow_once` option the run's scope allows, or null when the request waits. */
  private routineAnswer(
    live: Live,
    scope: PermissionScope,
    request: PermissionRequest,
  ): string | null {
    // A plan, user question and an MCP server's request are the user's to answer, whatever the scope.
    if (request.plan !== undefined || request.elicitation || request.questions) return null
    const entry = live.thread.byId[request.toolEntryId]
    if (entry?.kind !== 'tool') return null
    if (live.record.origin === 'bot_work') {
      const heuristicRisky = riskyRequest(entry.toolKind, entry.rawInput, request.shell)
      const computedRisk = request.risk ?? (heuristicRisky ? 'risky' : 'safe')
      if (computedRisk !== 'safe') return null
    }
    const bot = live.record.bot
    return scopeAnswer(
      scope,
      workDir(live.record),
      {
        toolKind: entry.toolKind,
        locations: entry.locations.map((location) => location.path),
        options: request.options,
      },
      this.deps.platform,
      bot ? (this.deps.botReadRoots?.(bot.botId, live.id) ?? []) : [],
    )
  }

  /** Classifies a pending Bot work session request and whether the Bot is forbidden to self-approve it. */
  private buildBotWorkPermissionSnapshot(
    live: Live,
    requestId: string,
    tool: ToolEntry | undefined,
    permission: NonNullable<ToolEntry['permission']>,
  ): BotWorkPermissionSnapshot | null {
    const bot = live.record.bot
    if (!bot) return null
    const toolKind = tool?.toolKind ?? 'other'
    const locations = tool?.locations ?? []
    let reason: BotWorkPermissionReason
    let requiresUser: boolean
    if (permission.questions && permission.questions.length > 0) {
      reason = 'question'
      requiresUser = false
    } else if (permission.plan !== undefined) {
      reason = 'plan'
      requiresUser = false
    } else if (permission.elicitation) {
      reason = 'elicitation'
      requiresUser = true
    } else if (permission.risky || (permission.risk && permission.risk !== 'safe')) {
      reason = 'risky'
      requiresUser = true
    } else {
      const effectiveScope = live.routineScope
      const readRoots = this.deps.botReadRoots?.(bot.botId, live.id) ?? []
      const inGrant =
        effectiveScope !== null &&
        withinScope(
          effectiveScope,
          workDir(live.record),
          { toolKind, locations: locations.map((loc) => loc.path) },
          this.deps.platform,
          readRoots,
        )
      if (!inGrant) {
        const outsidePath =
          locations.length > 0 &&
          effectiveScope !== null &&
          withinScope(
            { ...effectiveScope, level: 'commands', web: true },
            workDir(live.record),
            { toolKind, locations: locations.map((loc) => loc.path) },
            this.deps.platform,
            readRoots,
          ) === false
        reason = outsidePath ? 'outside_scope' : 'above_grant'
        requiresUser = true
      } else {
        reason = 'other'
        requiresUser = false
      }
    }
    return {
      workSessionId: live.id,
      botId: bot.botId,
      requestId,
      toolEntryId: tool?.id ?? '',
      toolTitle: tool?.title ?? t('attention.permission'),
      toolKind,
      agentId: live.record.agentId,
      hostId: this.deps.hostId ?? null,
      hostName: null,
      projectPath: live.record.projectPath,
      locations,
      ...(tool?.rawInput !== undefined ? { rawInput: tool.rawInput } : {}),
      permission,
      reason,
      requiresUser,
    }
  }

  /** The `allow_once` option a step's scope allows in its folder, or null to ask the user. */
  private stepAnswer(live: Live, request: PermissionRequest): string | null {
    if (request.plan !== undefined || request.elicitation || request.questions) return null
    const entry = live.thread.byId[request.toolEntryId]
    if (entry?.kind !== 'tool') return null
    return scopeAnswer(
      STEP_SCOPE,
      workDir(live.record),
      {
        toolKind: entry.toolKind,
        locations: entry.locations.map((location) => location.path),
        options: request.options,
      },
      this.deps.platform,
    )
  }

  private requestPermission(
    live: Live,
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionAnswer> {
    this.applyOutput(live, request.output)
    // The user already stopped this turn or closed the session: the request is moot.
    if (live.closing || live.turn?.cancelRequested) return Promise.resolve('cancelled')
    return this.pluginCheck(live, request, signal) ?? this.askPermission(live, request, signal)
  }

  /**
   * 仅执行插件的 `session.permissionRequested` 预检钩子（PLUG-7）：
   * - 未安装监听插件、非用户会话或非工具授权请求时直接返回 null；
   * - 若插件拒绝，确保工具条目可见并追加 `plugin_denial` 条目后返回拒绝答复；
   * - 若插件未拒绝，返回 null 交由调用方继续处理（自动放行或展示审批卡）。
   */
  private checkPermissionPlugin(
    live: Live,
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionAnswer | null> {
    const plugins = this.deps.plugins
    const deny = request.options.find((option) => option.kind === 'reject_once')
    if (
      !plugins?.wants('session.permissionRequested') ||
      live.record.origin !== 'user' ||
      request.questions ||
      request.plan !== undefined ||
      request.elicitation ||
      !deny
    ) {
      return Promise.resolve(null)
    }
    const existing = live.thread.byId[request.toolEntryId]
    const added = request.output.patches.find(
      (patch): patch is Extract<typeof patch, { op: 'entry.add' }> =>
        patch.op === 'entry.add' && patch.entry.id === request.toolEntryId,
    )?.entry
    const entry = existing ?? added
    const tool = entry?.kind === 'tool' ? entry : undefined
    const facts = requestFacts(tool)
    return plugins.check(this.summary(live.id), facts).then((denial) => {
      if (signal.aborted) throw signal.reason
      if (live.closing || live.turn?.cancelRequested) return 'cancelled'
      if (!denial) return null
      if (!live.thread.byId[request.toolEntryId]) this.applyOutput(live, request.output)
      this.emit(live, [
        {
          op: 'entry.update',
          id: request.toolEntryId,
          changes: {
            permission: null,
            permissionResult: { optionId: deny.id, kind: 'reject_once' },
          },
        },
        {
          op: 'entry.add',
          entry: {
            kind: 'plugin_denial',
            id: this.nextId(live),
            pluginId: denial.pluginId,
            plugin: denial.plugin,
            request: facts.command ?? facts.tool,
            reason: denial.reason,
            after: agentEntryBefore(live.thread),
          },
        },
      ])
      this.touch(live.id)
      // The agent hears who denied it and why, where its option takes a note.
      return denialAnswer(deny, denial)
    })
  }

  /**
   * Lets the plugins that hold `requests.check` look at a request to use a tool before anything
   * else answers or shows it; one of them may deny it and none can allow it. Null when no plugin
   * would look, so the request goes on at once. A question, a plan or a request of an MCP server
   * asks for no authorization, so it is not checked.
   */
  private pluginCheck(
    live: Live,
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionAnswer> | null {
    const plugins = this.deps.plugins
    const deny = request.options.find((option) => option.kind === 'reject_once')
    if (
      !plugins?.wants('session.permissionRequested') ||
      live.record.origin !== 'user' ||
      request.questions ||
      request.plan !== undefined ||
      request.elicitation ||
      !deny
    ) {
      return null
    }
    return this.checkPermissionPlugin(live, request, signal).then(
      (denied) => denied ?? this.askPermission(live, request, signal),
    )
  }

  private askPermission(
    live: Live,
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionAnswer> {
    // 受控会话（首轮定时任务、Bot 工作会话及 Bot 主会话专属工作域）在各自 scope 内自动放行；
    // 超出边界的路径或命令一律等待用户显式审批。
    const scopeActive =
      live.routineScope !== null && (live.record.origin !== 'routine' || !live.routineTurnEnded)
    if (scopeActive) {
      const optionId = this.routineAnswer(live, live.routineScope!, request)
      if (optionId !== null) {
        this.emit(live, [
          {
            op: 'entry.update',
            id: request.toolEntryId,
            changes: {
              permission: null,
              permissionResult: { optionId, kind: 'allow_once', by: 'routine' },
            },
          },
        ])
        this.touch(live.id)
        return Promise.resolve({ optionId })
      }
    }
    // A step answers inside its scope until it reports; anything else waits for the user.
    if (live.record.origin === 'task' && this.deps.task?.current?.working(live.id)) {
      const optionId = this.stepAnswer(live, request)
      if (optionId !== null) {
        this.emit(live, [
          {
            op: 'entry.update',
            id: request.toolEntryId,
            changes: {
              permission: null,
              permissionResult: { optionId, kind: 'allow_once', by: 'task' },
            },
          },
        ])
        this.touch(live.id)
        return Promise.resolve({ optionId })
      }
    }
    // Session-scoped auto-allow for Kettu-gated Pi workflow step sessions (enabled via task
    // Full access or clicking "Always allow in this session"). Never auto-approves plans,
    // questions, MCP elicitations, non-blocking cards, or destructive requests.
    const gateEntry = live.thread.byId[request.toolEntryId]
    if (
      live.sessionAlwaysAllow &&
      live.routineScope === null &&
      live.record.origin === 'task' &&
      request.plan === undefined &&
      !request.elicitation &&
      !request.questions &&
      !request.nonBlocking &&
      !(gateEntry?.kind === 'tool' && gateEntry.question !== undefined) &&
      request.risk !== 'destructive'
    ) {
      const allowOnce = request.options.find((option) => option.kind === 'allow_once')
      if (allowOnce) {
        this.emit(live, [
          {
            op: 'entry.update',
            id: request.toolEntryId,
            changes: {
              permission: null,
              permissionResult: { optionId: allowOnce.id, kind: 'allow_once', by: 'task' },
            },
          },
        ])
        this.touch(live.id)
        return Promise.resolve({ optionId: allowOnce.id })
      }
    }
    // Headless AutoFix sessions have no interactive UI prompt; anything outside their workspace
    // permission scope must be rejected immediately rather than hanging indefinitely.
    if (this.autoFixSessions.has(live.id)) {
      const deny = request.options.find((option) => option.kind === 'reject_once')
      this.emit(live, [
        {
          op: 'entry.update',
          id: request.toolEntryId,
          changes: {
            permission: null,
            permissionResult: deny
              ? { optionId: deny.id, kind: 'reject_once', by: 'routine' }
              : 'cancelled',
          },
        },
      ])
      this.touch(live.id)
      return Promise.resolve(deny ? { optionId: deny.id } : 'cancelled')
    }
    const requestId = `${this.requestPrefix}${++this.requestCounter}`
    const { elicitation } = request
    const plan = request.plan === undefined ? null : planRevision(live.thread, request.toolEntryId)
    const asked = live.thread.byId[request.toolEntryId]
    const heuristicRisky =
      asked?.kind === 'tool' && riskyRequest(asked.toolKind, asked.rawInput, request.shell)
    const computedRisk = request.risk ?? (heuristicRisky ? 'risky' : 'safe')
    const risky = computedRisk !== 'safe'
    const isPlainToolRequest =
      !request.questions &&
      plan === null &&
      !elicitation &&
      !request.nonBlocking &&
      !(asked?.kind === 'tool' && asked.question !== undefined)
    const sessionAllowAction = resolveSessionAlwaysAllowAction({
      agentId: live.record.agentId,
      origin: live.record.origin,
      config: live.thread.session.config,
      hasRoutineScope: live.routineScope !== null,
      routineTurnEnded: live.routineTurnEnded,
      isAutoFix: this.autoFixSessions.has(live.id),
      isPlainToolRequest,
      toolKind: asked?.kind === 'tool' ? asked.toolKind : undefined,
      risk: computedRisk,
      heuristicRisky,
      options: request.options,
      allowFullAccess: this.allowsAgentFullAccess(live.record.agentId),
    })
    const allowOnceForSession = sessionAllowAction
      ? (request.options.find((option) => option.kind === 'allow_once') ?? null)
      : null
    let options = request.options
    if (sessionAllowAction && allowOnceForSession) {
      const modeChoiceName =
        sessionAllowAction.kind === 'mode'
          ? (live.thread.session.config
              .find((o) => o.id === sessionAllowAction.optionId)
              ?.choices?.find((c) => c.value === sessionAllowAction.value)?.name ??
            sessionAllowAction.value)
          : null
      const sessionOption: PermissionOption = {
        id: KETTU_ALLOW_SESSION_OPTION_ID,
        name: t('permission.allowSession'),
        kind: 'allow_always',
        description:
          modeChoiceName !== null
            ? t('permission.allowSessionMode', { mode: modeChoiceName })
            : t('permission.allowSessionDescription'),
      }
      const nextOptions = [...request.options]
      const allowIdx = nextOptions.findIndex((option) => option.kind === 'allow_once')
      if (allowIdx >= 0) nextOptions.splice(allowIdx + 1, 0, sessionOption)
      else nextOptions.unshift(sessionOption)
      options = nextOptions
    }
    return new Promise<PermissionAnswer>((resolve, reject) => {
      const onAbort = (): void => {
        this.settlePermission(live, requestId, 'withdrawn')
        this.touch(live.id)
        reject(signal.reason)
      }
      const pending: PendingRequest = {
        requestId,
        toolEntryId: request.toolEntryId,
        options,
        ...(request.questions ? { questions: request.questions } : {}),
        plan: plan !== null,
        ...(elicitation ? { elicitation } : {}),
        outsideTurn: live.turn === null && !request.nonBlocking,
        nonBlocking: request.nonBlocking === true,
        ...(sessionAllowAction && allowOnceForSession
          ? { sessionAllow: { allowOnceId: allowOnceForSession.id, action: sessionAllowAction } }
          : {}),
        answer: (answer) => {
          signal.removeEventListener('abort', onAbort)
          resolve(answer)
        },
      }
      if (signal.aborted) {
        reject(signal.reason)
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      live.permissions.set(requestId, pending)
      this.emit(live, [
        {
          op: 'entry.update',
          id: request.toolEntryId,
          changes: {
            permission: {
              requestId,
              options,
              ...(request.questions ? { questions: request.questions } : {}),
              ...(plan ? { plan: { markdown: request.plan!, previous: plan.previous } } : {}),
              ...(elicitation ? { elicitation } : {}),
              risky,
              ...(request.risk ? { risk: request.risk } : {}),
              ...(request.reason ? { reason: request.reason } : {}),
            },
            permissionResult: null,
            ...(plan ? { planVersion: plan.version } : {}),
            ...(elicitation
              ? {
                  elicitation: {
                    server: elicitation.server,
                    kind: elicitation.kind,
                    ...(elicitation.kind === 'url' ? { url: elicitation.url } : {}),
                  },
                }
              : {}),
          },
        },
      ])
      const status = live.thread.session.status
      if (!request.nonBlocking && (status === 'running' || status === 'ready')) {
        this.update(live, {
          status: 'awaiting_permission',
          ...(live.thread.session.waitingBackground ? { waitingBackground: false } : {}),
        })
      }
      this.touch(live.id)
      this.updateBadge()
      const entry = live.thread.byId[request.toolEntryId]
      const tool = entry?.kind === 'tool' ? entry : undefined
      if (live.record.origin === 'routine' && !live.routineTurnEnded) {
        this.deps.routine?.current?.waiting(
          live.id,
          true,
          tool ? tool.title : t('attention.permission'),
        )
      } else if (live.record.origin === 'task' && this.deps.task?.current) {
        // A step's request needs the user as its task does, which says so once.
        this.deps.task.current.waiting(live.id, true)
      } else if (live.record.origin === 'bot_work') {
        // Bot work session requests go to the owning Bot first; only escalated items notify the user in main chat.
        const createdPermission = tool?.permission
        if (createdPermission) {
          const snapshot = this.buildBotWorkPermissionSnapshot(
            live,
            requestId,
            tool,
            createdPermission,
          )
          if (snapshot) this.deps.botWorkPermissionRequested?.(snapshot)
        }
      } else {
        const optionId = allowOnceOption(tool, options)
        const allow = options.find((option) => option.id === optionId)
        const deny = options.find((option) => option.kind === 'reject_once')
        const quick = liveQuickOptions(tool, options, request.questions, risky)
        const diff = permissionDiffCounts(tool)
        const body =
          request.questions && request.questions.length > 0 && request.questions[0]!.question
            ? request.questions[0]!.question
            : requestText(tool, workDir(live.record))
        this.deps.events.attention(
          live.id,
          'permission',
          this.titleOf(live),
          body,
          {
            id: requestId,
            ...(allow ? { allow: { optionId: allow.id, name: allow.name } } : {}),
            ...(allow && deny ? { deny: { optionId: deny.id, name: deny.name } } : {}),
            ...(quick.actionKind ? { actionKind: quick.actionKind } : {}),
            ...(quick.quickOptions ? { quickOptions: quick.quickOptions } : {}),
            ...(diff.diffAdded !== undefined ? { diffAdded: diff.diffAdded } : {}),
            ...(diff.diffRemoved !== undefined ? { diffRemoved: diff.diffRemoved } : {}),
          },
          requestFacts(tool),
        )
      }
    })
  }

  /** Clears one request with its result and settles the session's status. */
  private settlePermission(
    live: Live,
    requestId: string,
    result: NonNullable<ToolEntry['permissionResult']>,
  ): void {
    const pending = live.permissions.get(requestId)
    if (!pending) return
    live.permissions.delete(requestId)
    if (live.thread.byId[pending.toolEntryId]) {
      this.emit(live, [
        {
          op: 'entry.update',
          id: pending.toolEntryId,
          changes: { permission: null, permissionResult: result },
        },
      ])
    }
    this.stopWaiting(live)
    if (live.permissions.size === 0 && live.record.origin === 'routine') {
      this.deps.routine?.current?.waiting(live.id, false)
    }
    if (live.permissions.size === 0 && live.record.origin === 'task') {
      this.deps.task?.current?.waiting(live.id, false)
    }
    if (live.record.origin === 'bot_work') {
      this.deps.botWorkPermissionSettled?.(live.id, requestId, result)
    }
    this.updateBadge()
  }

  /**
   * Settles every pending request; after an exit the answer goes nowhere, but frees the handler.
   * `keepNonBlocking` leaves the requests no turn waits on, which a turn's end does not end.
   */
  private clearPermissions(
    live: Live,
    result: 'cancelled' | 'withdrawn',
    keepNonBlocking = false,
  ): void {
    for (const [requestId, pending] of [...live.permissions]) {
      if (keepNonBlocking && pending.nonBlocking) continue
      this.settlePermission(live, requestId, result)
      pending.answer('cancelled')
    }
    if (!keepNonBlocking && (live.closing || live.removing)) {
      for (const requestId of [...live.workRequests.keys()]) {
        this.settleBotWorkRequestEntry(live.id, requestId, 'withdrawn')
      }
    }
    // A new origin still waiting dies with the session's page: its card says it went unanswered.
    for (const [requestId, entryId] of [...live.origins]) {
      if (requestId.startsWith('device:')) {
        this.settleDeviceAccess(live.id, entryId, 'timeout')
        continue
      }
      if (requestId.startsWith('surface:')) {
        this.settleSurfaceAccess(live.id, entryId, 'timeout')
        continue
      }
      // A publish card waits its own time past the turn; put off when the session closes, it is
      // kept as a draft, as by Not now.
      if (requestId.startsWith('market:')) {
        if (keepNonBlocking) live.lateCards.add(entryId)
        else this.settleMarket(live.id, entryId, { decision: 'ended' })
        continue
      }
      // A settings card ends with its turn, changing nothing.
      if (requestId.startsWith('settings:')) {
        this.settleSettings(live.id, entryId, { decision: 'ended' })
        continue
      }
      // So does a Routine card.
      if (requestId.startsWith('routine:')) {
        this.settleRoutine(live.id, entryId, { decision: 'ended' })
        continue
      }
      // And an MCP library card.
      if (requestId.startsWith('mcp:')) {
        this.settleMcp(live.id, entryId, { decision: 'ended' })
        continue
      }
      // End unanswered Bot confirmation cards when the turn finishes.
      if (requestId.startsWith('bot:')) {
        this.settleBot(live.id, entryId, { decision: 'ended' })
        continue
      }
      // A Bot target authorization card waits its own time past the turn; closing or stopping the
      // session settles it as ended without granting access.
      if (requestId.startsWith('bot-target:')) {
        if (keepNonBlocking) live.lateCards.add(entryId)
        else this.settleBotTargetAccess(live.id, entryId, { decision: 'ended' })
        continue
      }
      // End unanswered blocking GenUI cards when the turn finishes.
      if (requestId.startsWith('genui:')) {
        this.settleGenUi(live.id, entryId, { kind: 'ended' })
        continue
      }
      // End unanswered Managed SSH cards when the turn finishes.
      if (requestId.startsWith('ssh-access:')) {
        this.settleSshAccessWait(live.id, entryId, { decision: 'ended' })
        continue
      }
      if (requestId.startsWith('ssh-exec:')) {
        this.settleSshExecWait(live.id, entryId, { decision: 'ended' })
        continue
      }
      if (requestId.startsWith('ssh-rollout:')) {
        this.settleSshRolloutWait(live.id, entryId, { decision: 'ended' })
        continue
      }
      live.origins.delete(requestId)
      this.originRequests.delete(requestId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'browser_origin' && entry.decision === null) {
        this.emit(live, [{ op: 'entry.update', id: entryId, changes: { decision: 'timeout' } }])
      }
    }
    // A step the agent asked for ends with its turn.
    if (live.ask) this.controlAskSettled(live.id, 'ended')
    // So does a first use of an app: the call that asked has no agent left to answer.
    for (const [requestId, entryId] of [...live.apps]) {
      live.apps.delete(requestId)
      this.appRequests.delete(requestId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'computer_app' && entry.decision === null) {
        this.emit(live, [{ op: 'entry.update', id: entryId, changes: { decision: 'timeout' } }])
      }
    }
    // And a setup: its call has no agent left to go on for.
    for (const [requestId, entryId] of [...live.setups]) {
      live.setups.delete(requestId)
      this.setupRequests.delete(requestId)
      const entry = live.thread.byId[entryId]
      if (entry?.kind === 'computer_setup' && entry.outcome === null) {
        this.emit(live, [{ op: 'entry.update', id: entryId, changes: { outcome: 'timeout' } }])
      }
    }
    this.stopWaiting(live)
    this.updateBadge()
  }

  /** Once no request or new site waits for the user, the session goes back to its turn or rests. */
  private stopWaiting(live: Live): void {
    if (this.blockingWaitingCount(live) > 0) return
    if (live.thread.session.status !== 'awaiting_permission') {
      if (waitingCount(live) === 0) this.refreshRelease(live)
      return
    }
    const nextStatus: SessionStatus = live.turn || live.childRunning ? 'running' : 'ready'
    this.update(live, { status: nextStatus })
    if (nextStatus === 'running' && this.hasQueuedWake(live) && this.canWakeInterruptible(live)) {
      void this.drainInterruptibleWait(live)
    }
  }

  respond(
    sessionId: string,
    requestId: string,
    answer:
      { optionId: string; note?: string } | { answers: QuestionAnswer[] } | { values: FormValues },
    device?: FromDevice,
    relayed?: PermissionRelay,
  ): void | Promise<void> {
    this.recordOf(sessionId)
    const live = this.live.get(sessionId)
    const workReq = live?.workRequests.get(requestId)
    if (live && workReq) {
      if (!this.deps.botWorkRequestAnswered) {
        throw notFound(t('session.waiting.permission.gone'))
      }
      return this.deps
        .botWorkRequestAnswered(sessionId, requestId, answer, device)
        .then((result) => {
          this.settleBotWorkRequestEntry(sessionId, requestId, result)
          live.answered.set(requestId, device ?? null)
          if (live.answered.size > ANSWERS_KEPT) {
            live.answered.delete(live.answered.keys().next().value!)
          }
        })
    }
    const pending = live?.permissions.get(requestId)
    if (live && !pending && live.answered.has(requestId)) {
      throw new HostError('not_found', t('session.waiting.permission.answered'), {
        reason: ALREADY_ANSWERED,
        device: live.answered.get(requestId) ?? null,
      })
    }
    if (!live || !pending) throw notFound(t('session.waiting.permission.gone'))
    let result: Exclude<NonNullable<ToolEntry['permissionResult']>, string>
    let given: PermissionAnswer
    const form = pending.elicitation?.kind === 'form' ? pending.elicitation : null
    let sessionAllow: PendingRequest['sessionAllow']
    if ('answers' in answer) {
      if (!pending.questions) throw invalidParams(`Request ${requestId} asks no questions`)
      result = questionsResult(pending.questions, answer.answers, device)
      given = answer
    } else if ('values' in answer) {
      const submit = pending.options.find((o) => o.kind === 'allow_once')
      if (!form || !submit) throw invalidParams(`Request ${requestId} holds no form`)
      const values = checkedValues(form.fields, answer.values)
      result = {
        optionId: submit.id,
        kind: submit.kind,
        fields: answeredFields(form.fields, values),
        ...(device ? { device } : {}),
      }
      given = { values }
    } else {
      const { optionId } = answer
      const option = pending.options.find((o) => o.id === optionId)
      if (!option) throw invalidParams(`${optionId} is not an option of request ${requestId}`)
      if (answer.note !== undefined && !option.note) {
        throw invalidParams(`${optionId} of request ${requestId} takes no note`)
      }
      // A form is submitted with its values, which an option alone does not carry.
      if (form && (option.kind === 'allow_once' || option.kind === 'allow_always')) {
        throw invalidParams(`Request ${requestId} takes the form's values`)
      }
      const note = answer.note?.trim() || undefined
      const tool = live.thread.byId[pending.toolEntryId]
      // A question's answer is what the card shows once answered, and a plan's the mode it builds
      // in; a permission's kind says enough.
      const answered = tool?.kind === 'tool' && tool.question !== undefined
      const named = pending.plan || (answered && option.kind !== 'reject_once')
      result = {
        optionId,
        kind: option.kind,
        ...(named ? { name: option.name } : {}),
        ...(note ? { note } : {}),
        ...(device ? { device } : {}),
        ...(relayed ? { relayed: { plugin: relayed.plugin, from: relayed.from } } : {}),
      }
      if (optionId === KETTU_ALLOW_SESSION_OPTION_ID && pending.sessionAllow) {
        sessionAllow = pending.sessionAllow
        given = { optionId: pending.sessionAllow.allowOnceId }
      } else {
        given = note ? { optionId, note } : { optionId }
      }
    }
    this.settlePermission(live, requestId, result)
    live.answered.set(requestId, device ?? null)
    if (live.answered.size > ANSWERS_KEPT) {
      live.answered.delete(live.answered.keys().next().value!)
    }
    if (sessionAllow?.action.kind === 'gate') {
      live.sessionAlwaysAllow = true
      live.record.sessionAlwaysAllow = true
      this.save(live)
      pending.answer(given)
      this.allowPendingForSessionGate(live)
      if (pending.outsideTurn) this.afterAnswer(live)
      if (live.pendingInterSession.length > 0 && this.blockingWaitingCount(live) === 0) {
        this.scheduleInterSessionDelivery(live, true)
      }
      this.touch(live.id)
      return
    }
    if (sessionAllow?.action.kind === 'mode') {
      const { optionId: modeOptionId, value: targetMode } = sessionAllow.action
      const fallbackAllowOnceId = sessionAllow.allowOnceId
      return this.setConfigOptionInternal(live.id, modeOptionId, targetMode, { remember: false })
        .then(() => {
          if (isFullAccessMode(targetMode)) live.startedMode = null
        })
        .catch((error: unknown) => {
          this.deps.diagnostics.log(
            'warn',
            `Session ${live.id} could not switch mode to ${targetMode} for session always-allow: ${agentError(error).message}`,
          )
          // Reflect truthfully on the folded card that only this single request was allowed.
          if (this.live.get(live.id) === live) {
            this.emit(live, [
              {
                op: 'entry.update',
                id: pending.toolEntryId,
                changes: {
                  permissionResult: {
                    ...result,
                    optionId: fallbackAllowOnceId,
                    kind: 'allow_once',
                  },
                },
              },
            ])
          }
        })
        .finally(() => {
          pending.answer(given)
          if (pending.outsideTurn) this.afterAnswer(live)
          if (live.pendingInterSession.length > 0 && this.blockingWaitingCount(live) === 0) {
            this.scheduleInterSessionDelivery(live, true)
          }
          this.touch(live.id)
        })
    }
    pending.answer(given)
    if (pending.outsideTurn) this.afterAnswer(live)
    if (live.pendingInterSession.length > 0 && this.blockingWaitingCount(live) === 0) {
      this.scheduleInterSessionDelivery(live, true)
    }
    this.touch(live.id)
  }

  /**
   * Withdraws pending requests that outlast a turn (non-blocking requests, or any request left
   * open while idle) so a finished or stopped workflow step never stays held waiting and cannot be
   * woken by a stale card.
   */
  withdrawPending(sessionId: string): void {
    const live = this.live.get(sessionId)
    if (!live) return
    const idle = live.turn === null
    let changed = false
    for (const [requestId, pending] of [...live.permissions]) {
      if (!pending.nonBlocking && !idle) continue
      this.settlePermission(live, requestId, 'withdrawn')
      pending.answer('cancelled')
      changed = true
    }
    const { queue } = live.thread.session
    const stale = queue.filter((item) => live.kettuQueued.get(item.id)?.due?.() === false)
    if (stale.length > 0) {
      const staleIds = new Set(stale.map((item) => item.id))
      const kept = queue.filter((item) => !staleIds.has(item.id))
      for (const item of stale) {
        live.queuedBy.delete(item.id)
        live.queuedLanguages.delete(item.id)
        const meta = live.kettuQueued.get(item.id)
        live.kettuQueued.delete(item.id)
        meta?.onDropped?.()
      }
      this.update(live, { queue: kept, ...(kept.length === 0 ? { queuePaused: false } : {}) })
      changed = true
    }
    if (changed) {
      this.persist(live)
      this.touch(live.id)
    }
  }

  /**
   * Answers a request on the user's behalf from a plugin's channel, by the path of their click but
   * only with allow once or deny of a plain permission request: never a question, a plan, a form
   * or anything that lasts.
   */
  relayPermission(
    sessionId: string,
    requestId: string,
    optionId: string,
    relay: PermissionRelay,
  ): void {
    this.recordOf(sessionId)
    const pending = this.live.get(sessionId)?.permissions.get(requestId)
    if (pending) {
      const option = pending.options.find((o) => o.id === optionId)
      const plain = !pending.questions && !pending.plan && !pending.elicitation
      if (!plain || (option?.kind !== 'allow_once' && option?.kind !== 'reject_once')) {
        throw new HostError('restricted', t('session.waiting.permission.notRelayable'))
      }
    }
    this.respond(sessionId, requestId, { optionId }, undefined, relay)
  }

  /**
   * After a request no turn waited on is answered, the queue goes on as after a turn, once the
   * agent had the chance to start one with the answer.
   */
  private afterAnswer(live: Live): void {
    setTimeout(() => {
      if (this.stopped || this.live.get(live.id) !== live || live.turn || live.closing) return
      this.drainQueue(live)
    }, 0)
  }

  /**
   * A message the agent's connection sends as the user's own, such as the note that sends a plan
   * back: at once when the session can start a turn, ahead of a waiting queue since it is the
   * answer the user just gave; behind the queue while a turn runs, unless `now` sends it into
   * that turn, as an answer an agent waits for must be.
   */
  private sendForUser(live: Live, text: string, options?: { approval?: true; now?: true }): void {
    if (this.live.get(live.id) !== live || live.closing) return
    const approval = options?.approval
    const content: UserContent[] = [{ type: 'text', text }]
    const { status, queue } = live.thread.session
    if (canSend(status)) {
      this.sendPrompt(live, content, undefined, undefined, undefined, approval)
      return
    }
    if (status !== 'running' && status !== 'awaiting_permission') {
      this.deps.diagnostics.log('warn', `Session ${live.id} could not take a message: ${status}`)
      return
    }
    const item = { id: randomUUID(), content, at: this.now(), ...(approval ? { approval } : {}) }
    this.update(live, { queue: [...queue, item] })
    this.persist(live)
    this.touch(live.id)
    if (approval && live.record.origin === 'task') {
      this.deps.task?.current?.turnStarted(live.id, { byUser: false })
    }
    if (!options?.now) {
      if (queue.length === 0 && !live.thread.session.queuePaused && this.canAutoSteer(live)) {
        void this.drainWaitingQueue(live)
      }
      return
    }
    // A turn that cannot take it leaves the message in the queue, which goes when the turn ends.
    this.steerItem(live, item.id).catch((error: unknown) => {
      this.deps.diagnostics.log(
        'warn',
        `Session ${live.id} kept a message queued: ${String(error)}`,
      )
    })
  }

  /**
   * Messages the agent took back unsent from its own queue, as on a stop: they wait at the front
   * of the session's queue, paused, as the queue does after a stop, so none goes out unseen.
   */
  private requeue(live: Live, texts: readonly string[]): void {
    if (this.live.get(live.id) !== live || texts.length === 0) return
    const at = this.now()
    const items: QueuedPrompt[] = texts.map((text) => ({
      id: randomUUID(),
      content: [{ type: 'text', text }],
      at,
    }))
    this.update(live, { queue: [...items, ...live.thread.session.queue], queuePaused: true })
    this.persist(live)
    this.touch(live.id)
  }

  // Config options.

  /** Runs config mutations for a session strictly one at a time without blocking on prior failures. */
  private serializeConfig<T>(sessionId: string, run: () => Promise<T>): Promise<T> {
    const previous = this.configQueues.get(sessionId)
    const result = previous ? previous.then(run) : run()
    const tail = result.then(
      () => {},
      () => {},
    )
    this.configQueues.set(sessionId, tail)
    void tail.finally(() => {
      if (this.configQueues.get(sessionId) === tail) this.configQueues.delete(sessionId)
    })
    return result
  }

  async setConfigOption(
    sessionId: string,
    optionId: string,
    value: string | boolean,
  ): Promise<void> {
    return this.setConfigOptionInternal(sessionId, optionId, value, { remember: true })
  }

  private async setConfigOptionInternal(
    sessionId: string,
    optionId: string,
    value: string | boolean,
    opts: { remember: boolean },
  ): Promise<void> {
    this.assertRegistered(sessionId)
    if (this.recordOf(sessionId).origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.noConfig'))
    }
    return this.serializeConfig(sessionId, async () => {
      this.assertRegistered(sessionId)
      let live = await this.revive(sessionId)
      if (live.detaching) {
        await live.detaching.catch(() => {})
        if (live.closing || this.live.get(sessionId) !== live) return
      }
      const status = live.thread.session.status
      if (
        (!live.connection && status !== 'closed' && status !== 'ready') ||
        live.opening ||
        live.rewinding
      ) {
        throw busyError(status)
      }
      const option = live.thread.session.config.find((o) => o.id === optionId)
      if (!option) throw invalidParams(t('session.noConfigOption', { option: optionId }))
      if (!isValueOf(option, value)) {
        throw invalidParams(t('session.notAChoice', { value: String(value), option: option.name }))
      }
      if (option.idleOnly && (live.turn || (status !== 'ready' && status !== 'closed'))) {
        throw new HostError('busy', t('session.configBetweenTurns', { option: option.name }))
      }
      if (
        harnessOf(live.record.agentId) === 'antigravity' &&
        option.category === 'mode' &&
        typeof value === 'string'
      ) {
        const currentFull = typeof option.value === 'string' && isFullAccessMode(option.value)
        const targetFull = isFullAccessMode(value)
        // Entering or leaving Full access requires restarting the agy process; reject when an
        // unanswered prompt, persistent background work, or an in-flight cancel would leave the
        // switch deadlocked or pending indefinitely (cancelling a pending switch always passes).
        if (currentFull !== targetFull) {
          if (live.turn?.cancelRequested) {
            throw new HostError('busy', t('antigravity.fullAccess.cancelling'))
          }
          if (this.hasBlockingPromptForAgyAccessSwitch(live, targetFull)) {
            throw new HostError('busy', t('antigravity.fullAccess.waitingPrompt'))
          }
          if (this.hasBlockingBackgroundForAgyAccessSwitch(live)) {
            throw new HostError('busy', t('antigravity.fullAccess.backgroundRunning'))
          }
        }
      }
      try {
        const targetMode =
          option.category === 'mode' && typeof value === 'string' ? value : undefined
        const connection = await this.attachClosed(live, targetMode)
        live.used = true
        if (optionId === SYNTHETIC_MODE_ID) {
          await connection.setMode(live.record.acpSessionId, value as string)
          if (live.closing || this.live.get(sessionId) !== live) return
          const next = live.thread.session.config.map((o): ConfigOption =>
            o.id === SYNTHETIC_MODE_ID ? { ...o, value } : o,
          )
          this.update(live, { config: next })
          if (live.saved) this.persist(live)
          if (opts.remember && this.shouldRememberOption(live, option)) {
            this.deps.options?.chose(live.record.agentId, option, value, next)
          }
        } else {
          const previousConfig = live.thread.session.config
          let config: ConfigOption[]
          let recreated = false
          if (this.shouldRecreatePreparedAgyMode(live, connection, option, value)) {
            recreated = true
            config = await this.recreatePreparedAgyMode(live, connection, option, value)
          } else {
            try {
              config = await connection.setConfigOption(live.record.acpSessionId, optionId, value)
            } catch (error) {
              // A model its agent process did not list when it attached is new to that process.
              if (!this.listedAfterAttach(live, option, value)) throw error
              live = await this.attachAgain(live)
              config = await live.connection!.setConfigOption(
                live.record.acpSessionId,
                optionId,
                value,
              )
            }
          }
          if (live.closing || this.live.get(sessionId) !== live) return
          const modelBefore = modelOf(previousConfig)
          const merged =
            !recreated &&
            harnessOf(live.record.agentId) === 'antigravity' &&
            option.category === 'mode'
              ? mergePreservedConfig(previousConfig, config)
              : config
          const next = mergeConfig(previousConfig, merged)
          const modelAfter = modelOf(next)
          const modelChanged =
            modelBefore !== null && modelAfter !== null && modelAfter !== modelBefore
          if (modelChanged) {
            live.contextRevision++
            live.contextOverflowCompactTried = false
            live.contextOverflowNoticeShown = false
          }
          this.update(live, {
            config: next,
            ...(modelChanged
              ? { context: { key: '', breakdown: null, loading: false, error: null } }
              : {}),
          })
          if (live.saved) this.persist(live)
          if (opts.remember && this.shouldRememberOption(live, option)) {
            this.deps.options?.chose(live.record.agentId, option, value, next)
          }
        }
        // 当模式成功切到完全访问（或已挂起切到完全访问）时，立即放行本会话及其原生子代理中
        // 正阻塞等待确认的纯工具权限请求，避免用户切换后仍被当前审批卡卡住。
        if (option.category === 'mode' && typeof value === 'string' && isFullAccessMode(value)) {
          const updated = live.thread.session.config.find((o) => o.id === optionId)
          const activeOrPendingFull =
            (typeof updated?.value === 'string' && isFullAccessMode(updated.value)) ||
            (typeof updated?.pending?.value === 'string' && isFullAccessMode(updated.pending.value))
          if (activeOrPendingFull) this.allowPendingForFullAccess(live)
        }
        if (live.prepared) {
          // Chosen again, so whatever the notice said of it (or its peer speed option) no longer holds.
          const peer = peerSpeedOptionId(optionId)
          live.prepared.notices = live.prepared.notices.filter(
            (n) => n.optionId !== optionId && (peer === null || n.optionId !== peer),
          )
          this.touch(live.id)
        }
      } catch (error) {
        throw agentError(error)
      }
    })
  }

  /**
   * Whether switching `option` to `value` on this unused prepared Antigravity session crosses the
   * full-access boundary and should recreate the session via `session/new` rather than restarting
   * through `session/resume`.
   */
  private shouldRecreatePreparedAgyMode(
    live: Live,
    connection: AgentConnection,
    option: ConfigOption,
    value: string | boolean,
  ): value is string {
    if (!live.prepared || live.turn !== null || live.thread.order.length > 0) return false
    if (harnessOf(live.record.agentId) !== 'antigravity') return false
    if (option.category !== 'mode' || typeof value !== 'string') return false
    if (connection.offersFullAccess?.() !== true) return false
    const currentFull = typeof option.value === 'string' && isFullAccessMode(option.value)
    return isFullAccessMode(value) !== currentFull
  }

  /**
   * Replaces an unused prepared Antigravity session with a clean `session/new` when entering or
   * leaving full access, closing the old prepared session and re-applying previously selected
   * config options (such as model and thought level) instead of going through `session/resume`.
   */
  private async recreatePreparedAgyMode(
    live: Live,
    connection: AgentConnection,
    modeOption: ConfigOption,
    targetMode: string,
  ): Promise<ConfigOption[]> {
    const { agentId } = live.record
    const oldAcpSessionId = live.record.acpSessionId
    const beforeConfig = live.thread.session.config
    const wantFull = isFullAccessMode(targetMode)
    const gone = (): boolean => live.closing || !live.prepared || this.live.get(live.id) !== live
    const runtime =
      this.deps.agents.runtime(agentId) ?? (await this.deps.agents.ensureReady(agentId))
    const activeConnection = runtime.connection
    if (gone()) return beforeConfig

    this.update(live, {
      config: beforeConfig.map((item) =>
        item.id === modeOption.id
          ? { ...item, pending: { value: targetMode, wait: 'restarting' } }
          : item,
      ),
    })

    const cwd = await this.cwdOf(live)
    if (gone()) return beforeConfig
    let attach = await this.attachOptions(live.id, live.record, runtime)
    if (wantFull) attach = { ...attach, fullAccess: true }
    if (gone()) return beforeConfig

    let setup: OpenedSession
    try {
      setup = await activeConnection.newSession(cwd, attach)
    } catch (error) {
      if (!gone()) this.update(live, { config: beforeConfig })
      throw error
    }

    if (gone()) {
      await this.removeUnlisted(live.id, runtime, setup.sessionId)
      return beforeConfig
    }

    // `AcpConnection.newSession` falls back to opening without the flag when agy refuses it;
    // reject an explicit switch to full access rather than silently falling back to default.
    const openedMode = setup.config.find((item) => item.id === modeOption.id)?.value
    if (wantFull && !(typeof openedMode === 'string' && isFullAccessMode(openedMode))) {
      await this.removeUnlisted(live.id, runtime, setup.sessionId)
      this.update(live, { config: beforeConfig })
      throw new HostError('agent_error', t('antigravity.fullAccess.enterFailed'))
    }

    this.deps.prepared?.add({ agentId, acpSessionId: setup.sessionId, cwd })
    if (oldAcpSessionId) {
      connection.unregister(oldAcpSessionId, live.target)
    }
    live.record.acpSessionId = setup.sessionId
    this.noteSystemPrompt(live.record, attach, setup.sessionId)
    this.stampConfig(live.record)
    this.attach(live, activeConnection)
    this.attachedOn(live, setup.harnessVersion, false)
    this.update(live, { acpSessionId: setup.sessionId })

    if (oldAcpSessionId && oldAcpSessionId !== setup.sessionId) {
      await this.removeUnlisted(live.id, runtime, oldAcpSessionId)
      this.deps.prepared?.remove(agentId, oldAcpSessionId)
    }

    if (gone()) return beforeConfig

    const restoreValues: Record<string, string | boolean> = {}
    for (const item of beforeConfig) {
      if (item.id === modeOption.id) continue
      restoreValues[item.id] = item.value
    }
    if (!wantFull) {
      restoreValues[modeOption.id] = targetMode
    }

    return this.applyStartOptions(live, activeConnection, restoreValues, {
      restore: true,
      remember: false,
      from: setup.config,
      stop: () => gone() || activeConnection.isClosed,
    })
  }

  /** 判断原生子代理会话是否沿 `parentId` 链路隶属于指定父会话（不包含独立 `user` 子会话）。 */
  private subagentBelongsTo(candidate: Live, rootId: string): boolean {
    if (candidate.record.origin !== 'subagent') return false
    let current: SessionRecord | undefined = candidate.record
    const seen = new Set<string>()
    while (current && current.origin === 'subagent' && current.parentId !== null) {
      if (seen.has(current.id)) return false
      seen.add(current.id)
      if (current.parentId === rootId) return true
      current = this.live.get(current.parentId)?.record ?? this.records.get(current.parentId)
    }
    return false
  }

  /** Returns `root` together with all live native subagents belonging to it (excluding user sub-sessions). */
  private fullAccessTargets(root: Live): Live[] {
    const targets: Live[] = [root]
    for (const candidate of this.live.values()) {
      if (candidate !== root && this.subagentBelongsTo(candidate, root.id)) {
        targets.push(candidate)
      }
    }
    return targets
  }

  /** Returns the `allow_once` option for a plain blocking tool permission request that Full access can auto-approve. */
  private autoAllowOptionForFullAccess(
    target: Live,
    pending: PendingRequest,
  ): PermissionOption | null {
    if (pending.questions || pending.plan || pending.elicitation || pending.nonBlocking) {
      return null
    }
    const entry = target.thread.byId[pending.toolEntryId]
    if (entry?.kind === 'tool' && entry.question !== undefined) return null
    return pending.options.find((o) => o.kind === 'allow_once') ?? null
  }

  /**
   * Returns whether an Antigravity session (or its native subagents) has an open blocking prompt
   * that would leave a full-access switch deadlocked waiting for user input. Entering Full access
   * during an active turn auto-approves plain tool permissions, so only prompts still requiring
   * explicit user action (questions, plans, elicitations, Kettu approval cards, or outside-turn
   * requests) block it; leaving Full access is blocked by any open prompt.
   */
  private hasBlockingPromptForAgyAccessSwitch(root: Live, enteringFullAccess: boolean): boolean {
    const canAutoAllowToolRequests = enteringFullAccess && root.turn !== null && !root.turn.ended
    for (const target of this.fullAccessTargets(root)) {
      const blockingOrigins = Math.max(0, target.origins.size - target.lateCards.size)
      if (
        blockingOrigins > 0 ||
        target.apps.size > 0 ||
        target.setups.size > 0 ||
        target.ask !== null
      ) {
        return true
      }
      for (const pending of target.permissions.values()) {
        if (pending.nonBlocking) continue
        if (
          !canAutoAllowToolRequests ||
          pending.outsideTurn ||
          this.autoAllowOptionForFullAccess(target, pending) === null
        ) {
          return true
        }
      }
      if (
        target.thread.session.status === 'awaiting_permission' &&
        (!canAutoAllowToolRequests || target.permissions.size === 0)
      ) {
        return true
      }
    }
    return false
  }

  /**
   * Returns whether an Antigravity session has active background commands, scheduled jobs, or
   * running subagents that would keep a full-access restart pending indefinitely.
   */
  private hasBlockingBackgroundForAgyAccessSwitch(live: Live): boolean {
    if (this.stillRunning(live) !== null) return true
    if (live.background || live.scheduled > 0) return true
    if (live.thread.session.waitingBackground === true) return true
    if ((live.thread.session.background ?? []).some((task) => task.status === 'running')) {
      return true
    }
    return this.workingSubagents(live).length > 0
  }

  /**
   * Auto-settles plain non-destructive pending tool permission requests on a Kettu-gated session
   * after the user selects "Always allow in this session".
   */
  private allowPendingForSessionGate(live: Live): void {
    let changed = false
    for (const [requestId, pending] of [...live.permissions]) {
      const entry = live.thread.byId[pending.toolEntryId]
      if (entry?.kind === 'tool' && entry.permission?.risk === 'destructive') continue
      const allow = this.autoAllowOptionForFullAccess(live, pending)
      if (!allow) continue
      this.settlePermission(live, requestId, { optionId: allow.id, kind: allow.kind, by: 'task' })
      pending.answer({ optionId: allow.id })
      if (pending.outsideTurn) this.afterAnswer(live)
      changed = true
    }
    if (changed) this.touch(live.id)
  }

  /**
   * Auto-settles plain blocking tool permission requests on `root` and its native subagents using
   * `allow_once`, leaving questions, plans, MCP elicitations, and non-blocking cards for the user.
   */
  private allowPendingForFullAccess(root: Live): void {
    for (const target of this.fullAccessTargets(root)) {
      let changed = false
      for (const [requestId, pending] of [...target.permissions]) {
        const allow = this.autoAllowOptionForFullAccess(target, pending)
        if (!allow) continue
        this.settlePermission(target, requestId, { optionId: allow.id, kind: allow.kind })
        pending.answer({ optionId: allow.id })
        if (pending.outsideTurn) this.afterAnswer(target)
        changed = true
      }
      if (changed) this.touch(target.id)
    }
  }

  /**
   * Lists the models the agent offers now in a session that listed them when it attached, or
   * kept them when its agent was let go, read from a hidden session in its folder.
   */
  async refreshModels(sessionId: string): Promise<void> {
    this.assertRegistered(sessionId)
    if (this.recordOf(sessionId).origin === 'subagent') return
    const live = await this.revive(sessionId)
    if (live.prepared || live.closing) return
    if (!live.connection && live.thread.session.status !== 'closed') return
    if (live.modelsRead) return live.modelsRead
    const readAt = live.modelsReadAt
    if (readAt !== null && this.now() - readAt < MODELS_FRESH_MS) return
    live.modelsRead = this.readModels(live).finally(() => {
      live.modelsRead = null
    })
    return live.modelsRead
  }

  private async readModels(live: Live): Promise<void> {
    const fresh = await this.deps.agents.readConfig(live.record.agentId, workDir(live.record))
    live.modelsReadAt = this.now()
    if (!fresh || live.closing || this.live.get(live.id) !== live) return
    const read = withFreshModels(live.thread.session.config, fresh)
    if (!read) return
    for (const model of read.added) live.refreshedModels.add(model)
    this.update(live, { config: read.config })
  }

  /** Whether `value` is a model that a read again added to what the session's process listed. */
  private listedAfterAttach(live: Live, option: ConfigOption, value: string | boolean): boolean {
    if (option.category !== 'model' || typeof value !== 'string') return false
    // Letting the agent go ends a session that was never saved, and a turn's work with it.
    return live.refreshedModels.has(value) && live.saved && this.holdReason(live) === null
  }

  /** Lets the session's agent go and attaches it again, which then lists what it offers now. */
  private async attachAgain(live: Live, why = 'models listed again'): Promise<Live> {
    this.release(live, why)
    await this.releasing.get(live.id)
    const again = await this.revive(live.id)
    await this.attachClosed(again)
    return again
  }

  // Closing, deleting and importing.

  /** A title of the user's own, kept in the index only, since ACP has no rename. */
  rename(sessionId: string, title: string | null): void {
    const record = this.recordOf(sessionId)
    this.bumpTitleMutation(sessionId)
    const value = title?.trim().replace(/\s+/g, ' ') || null
    if (value === null) delete record.customTitle
    else record.customTitle = value
    if (this.records.has(sessionId)) this.saveIndex()
    this.touch(sessionId)
  }

  pin(sessionId: string, pinned: boolean): void {
    const record = this.topLevel(sessionId)
    if (pinned === (record.pinnedAt !== undefined)) return
    if (pinned) record.pinnedAt = this.now()
    else delete record.pinnedAt
    this.saveRecord(sessionId)
  }

  /**
   * Detaches a GitHub PR, issue or stack reference from this session so neither the board nor the
   * sidebar lists it again on future scans or branch polls.
   */
  dismissReference(sessionId: string, url: string): void {
    const ref = githubReferenceOf(url)
    if (!ref) return
    const key = githubReferenceKey(ref.url)
    if (!key) return
    const live = this.live.get(sessionId)
    const record = live?.record ?? this.recordOf(sessionId)
    let changed = false
    const dismissed = dismissedReferenceKeys(record)
    if (!dismissed.has(key)) {
      record.dismissedReferences = [...(record.dismissedReferences ?? []), ref.url].slice(
        -MAX_DISMISSED_REFERENCES,
      )
      changed = true
    }
    if (record.pullRequests) {
      const kept = record.pullRequests.filter((item) => githubReferenceKey(item) !== key)
      if (kept.length !== record.pullRequests.length) {
        if (kept.length > 0) record.pullRequests = kept
        else delete record.pullRequests
        changed = true
      }
    }
    if (!changed) return
    if (live) {
      this.persist(live)
      this.touch(sessionId)
    } else {
      this.saveRecord(sessionId)
    }
  }

  /**
   * Takes a top-level session off the list, closed, with its sub-sessions; the index keeps them.
   * Without them, its subagents still go with it, and the sub-sessions in the list leave its tree
   * to stay there as sessions of their own until it is restored.
   */
  async archive(sessionId: string, subSessions = true): Promise<void> {
    const record = this.topLevel(sessionId)
    if (record.archivedAt !== undefined) return
    await this.settled(sessionId)
    const left = subSessions ? [] : this.listedSubSessions(sessionId)
    const staying = new Set(
      left.flatMap((child) => [child.id, ...this.descendants(child.id).map((item) => item.id)]),
    )
    const all = [...this.descendants(sessionId).filter((item) => !staying.has(item.id)), record]
    await this.closeAll(all, true)
    let clearedAnyInterrupted = false
    for (const item of all) {
      this.dropContinue(item.id)
      if (item.interrupted !== undefined) {
        delete item.interrupted
        clearedAnyInterrupted = true
        const live = this.live.get(item.id)
        if (live && live.thread.session.interrupted) {
          this.update(live, { interrupted: null })
        }
      }
    }
    for (const child of left) {
      child.parentId = null
      this.saveRecord(child.id)
    }
    if (left.length > 0) record.leftSubSessions = left.map((child) => child.id)
    else delete record.leftSubSessions
    delete record.pinnedAt
    record.archivedAt = this.now()
    this.saveRecord(sessionId)
    if (clearedAnyInterrupted) this.writeIndexNow()
    this.deps.events.ended(all.map((item) => item.id))
  }

  /**
   * The sub-sessions right under a session that the list shows, reached through its subagents,
   * which belong to it: not one archived on its own, nor one a window prepared and never sent.
   */
  private listedSubSessions(sessionId: string): SessionRecord[] {
    return this.children(sessionId).flatMap((child) => {
      if (child.origin === 'subagent') return this.listedSubSessions(child.id)
      const listed = child.archivedAt === undefined && !this.live.get(child.id)?.prepared
      return listed ? [child] : []
    })
  }

  /** Puts the sub-sessions a session left in the list when archived back under it. */
  private takeBackSubSessions(record: SessionRecord): void {
    const left = record.leftSubSessions
    if (!left) return
    delete record.leftSubSessions
    for (const id of left) {
      const child = this.live.get(id)?.record ?? this.records.get(id)
      // One deleted since stays gone, and one another tree took stays there.
      if (!child || child.parentId !== null) continue
      child.parentId = record.id
      // Only a top-level session is pinned.
      delete child.pinnedAt
      this.saveRecord(id)
    }
  }

  // The session tools: what the artifacts service calls, under the caller's id.

  /** A session the tools list: its record and live view, narrowed. */
  private toolSession(record: SessionRecord): ToolSession {
    const live = this.live.get(record.id)
    const remoteStarter = record.remoteStartedBy
      ? `remote:${record.remoteStartedBy.hostId}:${record.remoteStartedBy.sessionId}`
      : null
    return {
      id: record.id,
      title: record.customTitle ?? sanitizedTitle(live?.thread.session.title ?? record.title),
      agentId: record.agentId,
      status: live?.thread.session.status ?? 'closed',
      updatedAt: live?.thread.session.updatedAt ?? record.updatedAt,
      createdAt: record.createdAt,
      parentId: record.parentId,
      startedBy: record.startedBy ?? remoteStarter,
      archived: this.isArchived(record),
      projectPath: record.projectPath,
      ...(record.projectOwner ? { projectOwner: record.projectOwner } : {}),
      ...(this.deps.scratch.contains(record.projectPath) ? { scratch: true } : {}),
      origin: record.origin,
      botId: record.bot?.botId ?? null,
      ...(record.origin === 'routine'
        ? { routineAllowSubsessions: record.routineAllowSubsessions === true }
        : {}),
    }
  }

  /** Archived itself, or below a parent that is: a sub-session leaves with its tree. */
  private isArchived(record: SessionRecord): boolean {
    let current: SessionRecord | undefined = record
    const seen = new Set<string>()
    while (current && !seen.has(current.id)) {
      if (current.archivedAt !== undefined) return true
      seen.add(current.id)
      current =
        current.parentId === null
          ? undefined
          : (this.live.get(current.parentId)?.record ?? this.records.get(current.parentId))
    }
    return false
  }

  /** The session as a tool sees it; null for one no session list shows. */
  sessionInfo(sessionId: string): ToolSession | null {
    const record = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    if (!record || record.origin === 'subagent' || this.live.get(sessionId)?.prepared) return null
    return this.toolSession(record)
  }

  /** The project's sessions and their sub-sessions, as the tools list them, newest first. */
  toolSessions(projectPath: string): ToolSession[] {
    const key = pathKey(projectPath, this.deps.platform)
    const ids = new Set<string>([...this.records.keys(), ...this.live.keys()])
    const out: ToolSession[] = []
    for (const id of ids) {
      const info = this.sessionInfo(id)
      if (!info || pathKey(info.projectPath, this.deps.platform) !== key) continue
      out.push(info)
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** 列出本机所有项目中的非隐藏普通会话（用于跨项目 list_sessions 与已有会话协同）。 */
  allToolSessions(): ToolSession[] {
    const ids = new Set<string>([...this.records.keys(), ...this.live.keys()])
    const out: ToolSession[] = []
    for (const id of ids) {
      const info = this.sessionInfo(id)
      if (!info) continue
      out.push(info)
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /** 返回会话的身份类型（用于 MCP 按角色裁剪工具暴露）。 */
  sessionOrigin(sessionId: string): SessionRecord['origin'] | null {
    const record = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    return record?.origin ?? null
  }

  /** 一次性返回单会话摘要、最新回复、权限模式与模型选项（供跨机 sessions.toolInspect 使用）。 */
  async toolInspectSession(sessionId: string): Promise<RemoteSessionInspect> {
    this.recordOf(sessionId)
    const live = this.live.get(sessionId)
    if (live?.prepared) throw notFound(t('session.notFound'))
    const [lastReply, mode, choices] = await Promise.all([
      this.lastReply(sessionId),
      this.toolMode(sessionId),
      this.toolChoices(sessionId),
    ])
    const summary = this.summary(sessionId)
    return {
      summary,
      lastReply,
      mode,
      choices,
      held: this.firstHeld(sessionId),
    }
  }

  /** The sessions in the index or in memory that the given session's agent started. */
  startedBy(callerId: string): ToolSession[] {
    const seen = new Map<string, SessionRecord>()
    for (const record of this.records.values()) seen.set(record.id, record)
    for (const live of this.live.values()) seen.set(live.id, live.record)
    const out: ToolSession[] = []
    for (const record of seen.values()) {
      if (record.startedBy === callerId) out.push(this.toolSession(record))
    }
    return out
  }

  /**
   * Server-authoritative inheritance scope between `callerId` and a target project/host.
   * Only a verified user-started session on this host targeting the same host and project returns
   * `'same-scope'`; anything else fails closed to `'cross-scope'`.
   */
  inheritanceScope(
    callerId: string,
    target?: { projectPath?: string | null; hostId?: string | null },
  ): StartedScope {
    const caller = this.live.get(callerId)?.record ?? this.records.get(callerId)
    const grant = this.resolveStarterGrant(caller)
    if (grant.scope === 'same-scope') return 'same-scope'
    const targetHostId = target?.hostId === undefined ? this.hostId : target.hostId
    const targetProject =
      target?.projectPath === undefined ? (caller?.projectPath ?? null) : target.projectPath
    return resolveStartedScope(
      {
        verifiedParent: false,
        parentHostId: null,
        targetHostId,
        parentProject: null,
        targetProject,
      },
      (a, b) => samePath(a, b, this.deps.platform),
    )
  }

  /**
   * The rank the caller's mode holds the sessions it starts to: planning counts as asking.
   * For unranked harnesses, planning clamps to rank 1 while non-planning returns null.
   * For sessions governed by an explicit permission policy (workflow step, routine with
   * `permissionMode`, or owner Bot work session), returns the minimum of the policy ceiling and
   * the session's live mode rank.
   */
  starterRank(sessionId: string): ModeRank | null {
    const record = this.recordOf(sessionId)
    const live = this.live.get(sessionId)
    const config = live?.thread.session.config ?? []
    const liveRank = this.starterRankFromConfig(record.agentId, config)
    const policy = live?.taskPermission ?? record.permissionPolicy ?? null
    if (
      policy?.level &&
      (record.origin === 'task' ||
        record.origin === 'routine' ||
        (record.origin === 'bot_work' && record.bot?.sourceKind === 'main'))
    ) {
      const policyRank = workflowPermissionRank(policy.level)
      return liveRank !== null ? (Math.min(policyRank, liveRank) as ModeRank) : policyRank
    }
    return liveRank
  }

  private starterRankFromConfig(
    agentId: AgentId,
    config: readonly ConfigOption[],
  ): ModeRank | null {
    const harness = harnessOf(agentId)
    const effective = effectiveModeOf(agentId, config)
    if (!isRanked(harness)) {
      // Unranked agents in an explicit plan mode (e.g. OpenCode/Cline `plan`) stay capped to rank 1.
      return effective?.planning ? 1 : null
    }
    return starterRank(harness, effective?.value, effective?.planning === true)
  }

  /** Reads `starterRank` from memory when live, or from the stored thread when closed. */
  private async resolvedStarterRank(sessionId: string): Promise<ModeRank | null> {
    const record = this.recordOf(sessionId)
    const config = await this.toolConfig(record)
    return this.starterRankFromConfig(record.agentId, config)
  }

  /**
   * Whether the session's agent changes Kettu's settings without asking: a session the user
   * started, in Full access at this moment. One another session started, a workflow step's and a
   * routine's always ask, as do agents whose modes Kettu cannot rank.
   */
  settingsFullAccess(sessionId: string): boolean {
    const record = this.records.get(sessionId) ?? this.live.get(sessionId)?.record
    if (!record || record.origin !== 'user' || record.startedBy) return false
    return this.starterRank(sessionId) === 4
  }

  /** Maps a session's active harness permission mode and origin for Managed SSH policy checks. */
  sshSessionMode(sessionId: string): {
    mode: SshSessionMode
    unattended: boolean
    agentName: string
  } {
    const record = this.records.get(sessionId) ?? this.live.get(sessionId)?.record
    if (!record) return { mode: 'unknown', unattended: true, agentName: 'Agent' }
    const agentName = this.deps.agents.name(record.agentId)
    const unattended = record.origin === 'routine'
    const harness = harnessOf(record.agentId)
    const config = this.live.get(sessionId)?.thread.session.config ?? []
    const effective = effectiveModeOf(record.agentId, config)
    if (effective?.planning) return { mode: 'plan', unattended, agentName }
    const rank = starterRank(harness, effective?.value, false)
    const mode: SshSessionMode =
      rank === 4
        ? 'full_access'
        : rank === 3 || rank === 2
          ? 'auto'
          : rank === 1
            ? 'ask'
            : 'unknown'
    return { mode, unattended, agentName }
  }

  /**
   * What a session's mode lets its agent do with a terminal the user opened: Full access uses it
   * without asking, planning only reads it. A mode Kettu cannot rank asks.
   */
  surfaceAccessOf(sessionId: string): { fullAccess: boolean; planning: boolean } {
    const record = this.recordOf(sessionId)
    const harness = harnessOf(record.agentId)
    const config = this.live.get(sessionId)?.thread.session.config ?? []
    const effective = effectiveModeOf(record.agentId, config)
    const planning = effective?.planning === true
    const rank = starterRank(harness, effective?.value, planning)
    return { fullAccess: rank === 4, planning }
  }

  /** A session's options, from memory or its stored thread (falling back to `record.config`). */
  private async toolConfig(record: SessionRecord): Promise<ConfigOption[]> {
    const live = this.live.get(record.id)
    const config = live
      ? live.thread.session.config
      : ((await this.readThread(record))?.session.config ?? [])
    if (config.length > 0 && !isSyntheticOnlyConfig(config)) return config
    if (!record.config) return config
    const cached = this.deps.options?.get(record.agentId)?.config ?? []
    return cached.length > 0 ? chosenConfig(cached, record.config) : config
  }

  /** A session's model and level as the session tools show them. */
  async toolChoices(sessionId: string): Promise<ToolChoices> {
    const config = await this.toolConfig(this.recordOf(sessionId))
    const shown = (category: ConfigOption['category']): ToolMode | null => {
      const option = config.find((o) => o.category === category && o.type === 'select')
      if (typeof option?.value !== 'string') return null
      const name = option.choices?.find((choice) => choice.value === option.value)?.name
      return { id: option.value, name: name ?? option.value }
    }
    return { model: shown('model'), effort: shown('thought_level') }
  }

  /** Whether a started session's first message waits in its paused queue for the user. */
  firstHeld(sessionId: string): boolean {
    const live = this.live.get(sessionId)
    const starter = live?.record.startedBy
    if (!live || !starter || !live.thread.session.queuePaused) return false
    return live.thread.session.queue.some((item) => item.from?.sessionId === starter)
  }

  /** A session's permission mode, from memory or its stored thread; null when it has none. */
  async toolMode(sessionId: string): Promise<ToolMode | null> {
    const record = this.recordOf(sessionId)
    const config = await this.toolConfig(record)
    const optionId = modeOptionId(record.agentId)
    const option = config.find((candidate) =>
      optionId === null
        ? candidate.category === 'mode' && candidate.type === 'select'
        : candidate.id === optionId,
    )
    if (typeof option?.value !== 'string') return null
    const harness = harnessOf(record.agentId)
    if (isRanked(harness)) return { id: option.value, name: modeLabel(harness, option.value).name }
    const name = option.choices?.find((choice) => choice.value === option.value)?.name
    return { id: option.value, name: name ?? option.value }
  }

  /** The latest agent reply of a session's latest turn, from memory or the stored thread. */
  async lastReply(sessionId: string): Promise<string | null> {
    const live = this.live.get(sessionId)
    if (live) {
      this.flushPatches(live)
      return latestTurnReply(threadEntries(live.thread))
    }
    const record = this.recordOf(sessionId)
    const stored = await this.readThread(record)
    if (!stored) return null
    return latestTurnReply(stored.entries.map((item) => item.entry))
  }

  /**
   * Waits for an active turn on `sessionId` to settle, up to `timeoutMs`, returning immediately
   * when no turn is currently running.
   */
  async waitForTurnIdle(sessionId: string, timeoutMs = 15_000): Promise<void> {
    const live = this.live.get(sessionId)
    const activeTurn = live?.turn && !live.turn.ended ? live.turn : null
    if (!activeTurn || timeoutMs <= 0) return
    await new Promise<void>((resolve) => {
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve()
      }
      const timer = setTimeout(done, timeoutMs)
      timer.unref?.()
      activeTurn.ends.push(done)
    })
  }

  /** A session's agent's display name, for the notice an archive leaves. */
  agentName(sessionId: string): string {
    const record = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    return record ? this.deps.agents.name(record.agentId) : ''
  }

  /** The session's agent now, null for a session Kettu does not hold. */
  sessionAgent(sessionId: string): AgentId | null {
    return (this.live.get(sessionId)?.record ?? this.records.get(sessionId))?.agentId ?? null
  }

  /** The workflow task whose step the session does; null for any other session. */
  sessionTask(sessionId: string): SessionRecord['task'] | null {
    return (this.live.get(sessionId)?.record ?? this.records.get(sessionId))?.task ?? null
  }

  /** The skills and MCP servers commands added to the session; null when none did. */
  sessionCommandTools(sessionId: string): SessionRecord['commandTools'] | null {
    return (this.live.get(sessionId)?.record ?? this.records.get(sessionId))?.commandTools ?? null
  }

  /** The folder of a session that has not ended, which its HTML previews are served from. */
  openWorkFolder(sessionId: string): string | null {
    const record = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    return record && record.archivedAt === undefined ? this.workFolder(sessionId) : null
  }

  /** The folder the session works in, its worktree or its project; null for one Kettu does not hold. */
  workFolder(sessionId: string): string | null {
    const record = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    if (!record) return null
    const { worktree } = record
    return worktree && worktree.path !== '' && worktree.removed === undefined
      ? worktree.path
      : record.projectPath
  }

  /** The session's agent now and that agent's own id of it, null for a session Kettu does not hold. */
  agentSession(
    sessionId: string,
  ): { agentId: AgentId; agentSessionId: string; configDir: string | null } | null {
    const record = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    if (!record) return null
    return {
      agentId: record.agentId,
      agentSessionId: record.acpSessionId,
      configDir: record.configDir ?? null,
    }
  }

  /** The session's title as another thread's label shows it, "Untitled session" when it has none. */
  toolName(sessionId: string): string {
    const record = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    if (!record) return t('session.untitled')
    return (
      record.customTitle ??
      sanitizedTitle(this.live.get(sessionId)?.thread.session.title ?? record.title) ??
      t('session.untitled')
    )
  }

  /** Sets an agent-given title, which stays over generated ones while a user title still wins. */
  renameByAgent(sessionId: string, title: string): void {
    const record = this.recordOf(sessionId)
    if (record.customTitle !== undefined) return
    this.bumpTitleMutation(sessionId)
    record.titleSource = 'given'
    const live = this.live.get(sessionId)
    if (live) {
      live.titlePrompt = null
      live.titleLanguage = null
      this.update(live, { title })
      this.persist(live)
      this.touch(sessionId)
      return
    }
    record.title = title
    this.saveRecord(sessionId)
  }

  /** Archives the session when its running turn ends, however it ends; at once when none runs. */
  archiveWhenIdle(sessionId: string, byAgent: string): void {
    const live = this.live.get(sessionId)
    if (live?.turn && !live.turn.ended) {
      live.archiveAfterTurn = byAgent
      return
    }
    void this.archiveByAgent(sessionId, byAgent).catch((error: unknown) => {
      this.deps.diagnostics.log(
        'warn',
        `Could not archive session ${sessionId}: ${(error as Error).message}`,
      )
    })
  }

  /** Archives a session at once, as the session menu's Archive does; a sub-session, on its own. */
  async archiveByAgent(sessionId: string, byAgent: string): Promise<void> {
    const record = this.recordOf(sessionId)
    // A session that is not in memory gets its stored thread back, so the notice stays with it.
    if (!this.live.has(sessionId) && this.deps.threads) {
      const stored = await this.readThread(record).catch(() => null)
      if (stored) await this.revive(sessionId)
    }
    this.archiveNotice(sessionId, byAgent)
    if (record.parentId === null) {
      await this.archive(sessionId)
      return
    }
    await this.settled(sessionId)
    const all = [...this.descendants(sessionId), record]
    await this.closeAll(all, true)
    for (const item of all) this.dropContinue(item.id)
    delete record.pinnedAt
    record.archivedAt = this.now()
    this.saveRecord(sessionId)
    this.deps.events.ended(all.map((item) => item.id))
  }

  /**
   * Archives a session for the session that started it, which is done with it, so the reports of
   * its turns still waiting in that session's inter-session channel (or legacy queue) go too. A
   * session that archives itself, or one the user archives, still reports: its starter may be
   * waiting for that.
   */
  async archiveStarted(sessionId: string, byAgent: string): Promise<void> {
    const starterId = this.recordOf(sessionId).startedBy
    await this.archiveByAgent(sessionId, byAgent)
    if (!starterId) return
    this.dropPendingReports(starterId, new Set([sessionId]), null)
  }

  /**
   * Removes pending completion reports originating from `stoppedSessionIds` (scoped to `hostId`,
   * or local reports when null) waiting in `targetSessionId`'s inter-session channel or queue.
   */
  dropPendingReports(
    targetSessionId: string,
    stoppedSessionIds: ReadonlySet<string>,
    hostId: string | null = null,
  ): number {
    if (stoppedSessionIds.size === 0) return 0
    const shouldDrop = (item: QueuedPrompt): boolean => {
      const from = item.from
      if (!from?.ended) return false
      if (!stoppedSessionIds.has(from.sessionId)) return false
      if (hostId !== null) return from.hostId === hostId
      return from.hostId === undefined || from.hostId === null
    }
    const target = this.live.get(targetSessionId)
    if (!target) {
      const record = this.records.get(targetSessionId)
      if (!record?.pendingInterSession?.length) return 0
      const rest = record.pendingInterSession.filter((item) => !shouldDrop(item))
      const dropped = record.pendingInterSession.length - rest.length
      if (dropped === 0) return 0
      if (rest.length > 0) record.pendingInterSession = rest
      else delete record.pendingInterSession
      this.saveIndex()
      return dropped
    }
    let dropped = 0
    const nextPending = target.pendingInterSession.filter((item) => !shouldDrop(item))
    if (nextPending.length !== target.pendingInterSession.length) {
      dropped += target.pendingInterSession.length - nextPending.length
      target.pendingInterSession = nextPending
      if (nextPending.length === 0 && target.interSessionTimer) {
        clearTimeout(target.interSessionTimer)
        target.interSessionTimer = null
      }
    }
    const { queue } = target.thread.session
    const rest = queue.filter((item) => !shouldDrop(item))
    if (rest.length !== queue.length) {
      dropped += queue.length - rest.length
      this.update(target, { queue: rest, ...(rest.length === 0 ? { queuePaused: false } : {}) })
    }
    if (dropped > 0) {
      this.persist(target)
      this.touch(target.id)
    }
    return dropped
  }

  /**
   * What an archive at the end of this turn would stop, named as the notice lists it: the
   * session's background work and anything its sub-sessions run. Null when nothing.
   */
  private workLeft(live: Live): string | null {
    const names: string[] = []
    for (const work of this.runningWork([live.id])) {
      const own = work.sessionId === live.id
      if (!own && (work.turn || work.waiting > 0)) names.push(work.title ?? t('session.untitled'))
      names.push(...work.commands, ...work.tasks, ...work.subagents)
      if (work.scheduled > 0) names.push(t('notice.scheduledJobs', { count: work.scheduled }))
      if (work.unnamed) names.push(t('notice.backgroundWork'))
    }
    return names.length > 0 ? names.join(t('notice.listSeparator')) : null
  }

  /** The archive an agent asked for did not happen: the turn left work running. */
  private notArchivedNotice(live: Live, byAgent: string, work: string): void {
    if (this.live.get(live.id) !== live) return
    this.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.nextId(live),
          severity: 'info',
          title: t('notice.notArchivedByAgent.title', { agent: byAgent }),
          description: t('notice.notArchivedByAgent.description', { work }),
          after: agentEntryBefore(live.thread),
        },
      },
    ])
  }

  /** The info notice an archived session's thread gets, "Claude Code archived this session". */
  private archiveNotice(sessionId: string, byAgent: string): void {
    const live = this.live.get(sessionId)
    if (!live) return
    this.emit(live, [
      {
        op: 'entry.add',
        entry: {
          kind: 'notice',
          id: this.nextId(live),
          severity: 'info',
          title: t('notice.archivedByAgent', { agent: byAgent }),
          after: agentEntryBefore(live.thread),
        },
      },
    ])
  }

  /** Remembered `model` and `thought_level` values for `agentId`, excluding per-model extras. */
  private rememberedModelOptions(agentId: AgentId): Record<string, string | boolean> {
    const entry = this.deps.options?.get(agentId)
    if (!entry) return {}
    const allowed = new Set(
      [...entry.config, ...Object.values(entry.levels)]
        .filter((o) => o.category === 'model' || o.category === 'thought_level')
        .map((o) => o.id),
    )
    const options: Record<string, string | boolean> = {}
    for (const [id, value] of Object.entries(entry.remembered)) {
      if (allowed.has(id)) options[id] = value
    }
    return options
  }

  /**
   * The model and level a session the caller starts with `agentId` takes when the caller names
   * none: with the caller's agent its own, with another the ones New session remembers.
   */
  carriedOptions(callerId: string, agentId: AgentId): Record<string, string | boolean> {
    const caller = this.recordOf(callerId)
    if (agentId !== caller.agentId) return this.rememberedModelOptions(agentId)
    const options: Record<string, string | boolean> = {}
    const config = this.live.get(callerId)?.thread.session.config ?? []
    for (const option of config) {
      if (option.category !== 'model' && option.category !== 'thought_level') continue
      options[option.id] = option.value
    }
    return options
  }

  /**
   * Captures the effective permission policy from `sourceSessionId` for a workflow task started
   * from it, reading live memory or falling back to the persisted thread store when closed.
   */
  async workflowPermission(sourceSessionId: string): Promise<TaskPermissionPolicy | null> {
    const record = this.live.get(sourceSessionId)?.record ?? this.records.get(sourceSessionId)
    if (!record) return null
    const config = await this.toolConfig(record)
    return captureTaskPermissionFromConfig(record.agentId, config, 'inherited')
  }

  /**
   * The model and reasoning-effort options inherited from `sourceSessionId` for a workflow step
   * starting on `targetAgentId`. Reads memory when live and falls back to the stored thread when
   * closed; cross-agent starts only inherit the source model when `targetAgentId` offers it.
   */
  async workflowOptions(
    sourceSessionId: string,
    targetAgentId: AgentId,
  ): Promise<Record<string, string | boolean>> {
    const record = this.live.get(sourceSessionId)?.record ?? this.records.get(sourceSessionId)
    if (!record) return {}
    const config = await this.toolConfig(record)
    return workflowOptionsFromConfig(
      record.agentId,
      config,
      record.model ?? null,
      targetAgentId,
      this.deps.options?.get(targetAgentId) ?? null,
    )
  }

  /**
   * Starts a sub-session of the caller with its first prompt and start values. Within the same
   * host and project, the child inherits the caller's current effective permission mode (including
   * Full access) unless a narrower mode is requested, and never escalates above it; across
   * projects or hosts, Full access is never carried over automatically.
   */
  async startFromTool(
    callerId: string,
    params: {
      prompt: string
      title?: string
      agentId?: AgentId
      mode?: string
      options: Record<string, string | boolean>
      report: boolean
      /** A role to start as, by its reference. */
      role?: string
      /** Optional target project path; null creates a no-project scratch session. */
      projectPath?: string | null
      /** Optional target host identity. */
      targetHostId?: string
      /** Optional: start the new session in an isolated git worktree (when not sharing parent worktree). */
      worktree?: boolean
    },
  ): Promise<string> {
    const caller = this.recordOf(callerId)
    const agentId = params.agentId ?? caller.agentId
    const targetProject = params.projectPath === undefined ? caller.projectPath : params.projectPath
    const targetHostId = params.targetHostId ?? this.hostId
    const resolvedTarget =
      targetProject === null
        ? null
        : params.projectPath === undefined
          ? caller.projectPath
          : await this.deps.projects.resolveDirectory(targetProject)
    const sameProject =
      resolvedTarget !== null && samePath(caller.projectPath, resolvedTarget, this.deps.platform)
    const sameHost = targetHostId === this.hostId
    const from: FromSession = {
      sessionId: callerId,
      title: this.toolName(callerId),
      ...(params.report ? {} : { report: false }),
    }
    const options = { ...this.startModeOf(agentId), ...params.options }
    const callerLive = this.live.get(callerId)
    const inheritedScope =
      callerLive?.routineScope !== null && callerLive?.routineScope !== undefined
        ? callerLive.routineScope
        : undefined
    const summary = await this.create({
      agentId,
      projectPath: resolvedTarget,
      ...(sameProject && sameHost ? { parentId: callerId } : {}),
      options,
      prompt: [{ type: 'text', text: params.prompt }],
      startedBy: callerId,
      startedMode: { starter: this.starterRank(callerId), wanted: params.mode ?? null },
      parentHostId: this.hostId,
      targetHostId,
      from,
      ...(inheritedScope ? { scope: inheritedScope } : {}),
      ...(params.worktree && !(sameProject && sameHost) && resolvedTarget !== null
        ? { worktree: { base: 'HEAD' } }
        : {}),
      ...(params.role === undefined ? {} : { role: params.role }),
      ...(params.title === undefined ? {} : { title: params.title }),
    })
    const live = this.live.get(callerId)
    if (live) {
      this.emit(live, [startedPatch(live.thread, summary.id, () => this.nextId(live))])
      live.used = true
    }
    return summary.id
  }

  /**
   * Why a session cannot manually delegate tasks to another agent, or null when allowed.
   * Mirrors `start_session` nesting and archive boundaries: only non-archived top-level user
   * sessions can spawn delegated child sessions.
   */
  private delegateUnavailableReason(record: SessionRecord): DelegateUnavailableReason | null {
    if (record.origin !== 'user') return 'not_user_session'
    if (record.startedBy !== undefined || record.parentId !== null) return 'nested_session'
    if (this.isArchived(record)) return 'archived'
    if (this.isProjectArchived(record)) return 'project_archived'
    return null
  }

  /**
   * Lists agents on this host available for manual task delegation from `sessionId`, together with
   * each target agent's #2727 permission ceiling and inherited default mode.
   */
  async delegateAgents(
    sessionId: string,
    agentStatuses: readonly AgentStatus[],
    defaultModeOf?: (agentId: AgentId, callerId: string) => Promise<string | null>,
  ): Promise<DelegateAgentsResult> {
    const record = this.recordOf(sessionId)
    if (this.live.get(sessionId)?.prepared) throw notFound(t('session.notFound'))
    const reason = this.delegateUnavailableReason(record)
    if (reason !== null) return { canDelegate: false, reason, agents: [] }

    const scope = this.inheritanceScope(sessionId, {
      projectPath: record.projectPath,
      hostId: this.hostId,
    })
    const starter = await this.resolvedStarterRank(sessionId)
    const listed = agentStatuses.flatMap((status) => {
      const state = toolAgentStatus(status)
      return state && state !== 'not_installed' ? [{ status, state }] : []
    })

    const agents: DelegateTargetAgent[] = await Promise.all(
      listed.map(async ({ status, state }) => {
        const harness = harnessOf(status.id)
        if (!isRanked(harness)) {
          return {
            id: status.id,
            name: status.name,
            harnessId: status.harnessId,
            harnessName: status.harnessName,
            isCurrent: status.id === record.agentId,
            status: state,
            modes: [],
            inheritedMode: null,
          }
        }
        const allowFullAccess = this.allowsAgentFullAccess(status.id)
        let ceiling: ModeRank
        let defaultId: string
        if (scope === 'same-scope' && starter !== null) {
          ceiling = startedCeiling(starter, harness, null, scope)
          defaultId = inheritedMode(harness, ceiling, { allowFullAccess })
        } else {
          const configured =
            startModeIn(this.deps.settings(), status.id) ??
            (await defaultModeOf?.(status.id, sessionId)) ??
            defaultMode(harness)
          ceiling = startedCeiling(starter, harness, configured, scope)
          defaultId = startedMode(harness, configured, ceiling, { allowFullAccess })
        }
        const allowed = startableModes(harness, ceiling, { allowFullAccess })
        const modes = allowed.map((id) => ({ id, ...modeLabel(harness, id) }))
        return {
          id: status.id,
          name: status.name,
          harnessId: status.harnessId,
          harnessName: status.harnessName,
          isCurrent: status.id === record.agentId,
          status: state,
          modes,
          inheritedMode: { id: defaultId, name: modeLabel(harness, defaultId).name },
        }
      }),
    )

    return { canDelegate: true, agents }
  }

  /**
   * Manually delegates a user-authored task from `params.sessionId` directly to `params.agentId`
   * in a child session on the same host and project. Enforces #2727 server-authoritative permission
   * inheritance and reports completion or failure back to the parent session.
   */
  async delegate(
    params: {
      sessionId: string
      agentId: AgentId
      content: UserContent[]
      mode?: string
      title?: string
      language?: string
    },
    agentStatuses: readonly AgentStatus[],
    device?: FromDevice,
  ): Promise<SessionSummary> {
    const parent = this.recordOf(params.sessionId)
    if (this.live.get(params.sessionId)?.prepared) throw notFound(t('session.notFound'))
    const reason = this.delegateUnavailableReason(parent)
    if (reason === 'not_user_session') {
      throw new HostError('restricted', t('session.delegate.notUserSession'))
    }
    if (reason === 'nested_session') {
      throw new HostError('restricted', t('session.delegate.nestedSession'))
    }
    if (reason === 'archived') {
      throw new HostError('restricted', t('session.archived'))
    }
    if (reason === 'project_archived') {
      throw new HostError('restricted', t('session.projectArchived'))
    }

    const targetStatus = agentStatuses.find((status) => status.id === params.agentId)
    const targetState = targetStatus ? toolAgentStatus(targetStatus) : null
    if (!targetStatus || !targetState) {
      throw invalidParams(t('session.delegate.agentUnavailable', { agent: params.agentId }))
    }
    if (targetState === 'not_installed') {
      throw new HostError('restricted', t('agent.notInstalled', { agent: targetStatus.name }))
    }
    if (targetState === 'installing') {
      throw new HostError('busy', t('agent.busyInstalling', { agent: targetStatus.name }))
    }

    if (params.mode !== undefined) {
      const harness = harnessOf(params.agentId)
      if (!isRanked(harness)) {
        throw invalidParams(t('session.delegate.modeUnsupported', { agent: targetStatus.name }))
      }
      if (!startableModes(harness, FULL_ACCESS_RANK).includes(params.mode)) {
        throw invalidParams(
          t('session.delegate.modeInvalid', { agent: targetStatus.name, mode: params.mode }),
        )
      }
    }

    const hasContent = params.content.some((item) =>
      item.type === 'text' ? item.text.trim().length > 0 : true,
    )
    if (!hasContent) {
      throw invalidParams(t('session.delegate.emptyPrompt'))
    }

    // Revive a closed parent into memory (without starting its agent) so `starterRank` reads its
    // real persisted config and `session_started` is emitted cleanly into its thread.
    const parentLive = this.live.get(params.sessionId) ?? (await this.revive(params.sessionId))
    // User-initiated delegation resets report pausing so the child's result always returns.
    this.reportsSent.delete(params.sessionId)

    const options = {
      ...this.carriedOptions(params.sessionId, params.agentId),
      ...this.startModeOf(params.agentId),
    }
    const from: FromSession = {
      sessionId: params.sessionId,
      title: this.toolName(params.sessionId),
    }
    const summary = await this.create({
      agentId: params.agentId,
      projectPath: parent.projectPath,
      parentId: params.sessionId,
      options,
      prompt: params.content,
      startedBy: params.sessionId,
      startedMode: {
        starter: this.starterRank(params.sessionId),
        wanted: params.mode ?? null,
      },
      parentHostId: this.hostId,
      targetHostId: this.hostId,
      from,
      ...(device ? { device } : {}),
      ...(params.title === undefined ? {} : { title: params.title }),
      ...(params.language === undefined ? {} : { language: params.language }),
    })
    this.emit(parentLive, [
      startedPatch(parentLive.thread, summary.id, () => this.nextId(parentLive)),
    ])
    parentLive.used = true
    this.persist(parentLive)
    this.touch(parentLive.id)
    return summary
  }

  /**
   * Records a user-initiated cross-host delegation notice (`phase: 'started'`) or its completion
   * or failure report (`phase: 'report'`) in the origin session's thread. Idempotent by
   * `delegationId` and `phase` so reconnects or duplicate events never append duplicate entries.
   */
  async recordRemoteDelegation(params: RemoteDelegationRecordParams): Promise<{ entryId: string }> {
    this.recordOf(params.sessionId)
    if (this.live.get(params.sessionId)?.prepared) throw notFound(t('session.notFound'))
    const live = this.live.get(params.sessionId) ?? (await this.revive(params.sessionId))
    for (let i = live.thread.order.length - 1; i >= 0; i--) {
      const existing = live.thread.byId[live.thread.order[i]!]
      if (
        existing?.kind === 'remote_delegation' &&
        existing.delegationId === params.delegationId &&
        existing.phase === params.phase
      ) {
        return { entryId: existing.id }
      }
    }
    const entry: RemoteDelegationEntry = {
      kind: 'remote_delegation',
      id: this.nextId(live),
      delegationId: params.delegationId,
      phase: params.phase,
      targetHostId: params.targetHostId,
      targetHostName: params.targetHostName,
      ...(params.targetHostPlatform !== undefined
        ? { targetHostPlatform: params.targetHostPlatform }
        : {}),
      targetSessionId: params.targetSessionId,
      targetProjectPath: params.targetProjectPath,
      targetProjectName: params.targetProjectName,
      targetAgentId: params.targetAgentId,
      targetAgentName: params.targetAgentName,
      targetTitle: params.targetTitle,
      ...(params.promptPreview !== undefined ? { promptPreview: params.promptPreview } : {}),
      ...(params.outcome !== undefined ? { outcome: params.outcome } : {}),
      ...(params.summary !== undefined ? { summary: params.summary } : {}),
      ...(params.error !== undefined ? { error: params.error } : {}),
      at: params.at ?? this.now(),
      after: agentEntryBefore(live.thread),
    }
    this.emit(live, [{ op: 'entry.add', entry }])
    live.used = true
    if (params.phase === 'report' && !this.inFront(live.id)) {
      live.unread = true
    }
    this.persist(live)
    this.touch(live.id)
    if (params.phase === 'report') this.updateBadge()
    return { entryId: entry.id }
  }

  /**
   * Starts a top-level session for a plugin in `projectPath`, or in a scratch folder of its own
   * when that is null. As for a session an agent starts, its mode is held to Auto at most and
   * never full access, and it is marked as started by the plugin.
   */
  async startFromPlugin(
    pluginId: string,
    params: {
      prompt: string
      projectPath: string | null
      agentId: AgentId
      mode?: string
      title?: string
    },
  ): Promise<string> {
    const summary = await this.create({
      agentId: params.agentId,
      projectPath: params.projectPath,
      options: this.rememberedModelOptions(params.agentId),
      prompt: [{ type: 'text', text: params.prompt }],
      startedBy: pluginStarter(pluginId),
      startedMode: { starter: null, wanted: params.mode ?? null },
      ...(params.title === undefined ? {} : { title: params.title }),
    })
    return summary.id
  }

  /** Prompts a session the plugin started, as an agent's message to one it started goes. */
  async sendFromPlugin(pluginId: string, sessionId: string, text: string): Promise<ToolDelivery> {
    if (this.recordOf(sessionId).startedBy !== pluginStarter(pluginId)) {
      throw new HostError('restricted', 'The plugin can message only the sessions it started')
    }
    return this.sendFromTool(sessionId, text, undefined, false)
  }

  /** Returns a shallow copy of pending inter-session messages/reports for diagnostics and tests. */
  pendingInterSessionOf(sessionId: string): readonly QueuedPrompt[] {
    const live = this.live.get(sessionId)
    if (live) return [...live.pendingInterSession]
    return [...(this.records.get(sessionId)?.pendingInterSession ?? [])]
  }

  /**
   * Whether a stored user entry belongs to an inter-session follow-up or completion report rather
   * than a human prompt or a child session's initial task prompt.
   */
  private isInterSessionEntry(thread: ThreadState, entry: ThreadEntry): boolean {
    if (entry.kind !== 'user' || !entry.from) return false
    if (entry.from.ended !== undefined) return true
    const firstUserId = thread.order.find((id) => thread.byId[id]?.kind === 'user')
    return entry.id !== firstUserId
  }

  /** Whether the running turn currently has an active context compaction entry. */
  private hasActiveCompaction(live: Live): boolean {
    if (!live.turn || live.turn.ended) return false
    return this.turnEntries(live, live.turn).some(
      (entry) => entry.kind === 'compaction' && entry.status === 'in_progress',
    )
  }

  /**
   * Whether an inter-session message or report can be steered directly into the active turn
   * without blocking on user queue state (`queuePaused` or queued user drafts) and without
   * colliding with pending blocking approvals or context compaction.
   */
  private canSteerInterSession(live: Live): boolean {
    return (
      !this.stopped &&
      !live.closing &&
      !live.removing &&
      !live.autoSteering &&
      !live.wakingInterruptible &&
      !live.deliveringInterSession &&
      live.thread.session.status === 'running' &&
      live.turn !== null &&
      !live.turn.ended &&
      !live.turn.autoCompact &&
      live.connection !== null &&
      this.blockingWaitingCount(live) === 0 &&
      !this.hasActiveCompaction(live) &&
      this.deps.agents.has(live.record.agentId) &&
      !this.deps.agents.isDisabled(live.record.agentId) &&
      this.deps.agents.status(live.record.agentId).capabilities.steering
    )
  }

  /**
   * Takes the next batch from `pendingInterSession`: consecutive child-session completion reports
   * (`from.ended`) are coalesced into one batch so N parallel children wake the caller in a single
   * model turn/steer, while explicit `send_message` prompts are delivered individually in FIFO order.
   */
  private takeInterSessionBatch(live: Live): QueuedPrompt[] {
    const pending = live.pendingInterSession
    if (pending.length === 0) return []
    const first = pending[0]!
    if (!first.from?.ended) return [first]
    const batch: QueuedPrompt[] = []
    for (const item of pending) {
      if (!item.from?.ended) break
      batch.push(item)
    }
    return batch
  }

  /** Builds the wire prompt sent to the agent for an inter-session batch. */
  private interSessionWireContent(batch: readonly QueuedPrompt[]): UserContent[] {
    if (batch.length === 1) return batch[0]!.content
    const texts = batch.map((item) =>
      item.content
        .map((part) => (part.type === 'text' ? part.text : ''))
        .join('\n')
        .trim(),
    )
    return [{ type: 'text', text: combineReportTexts(texts) }]
  }

  /** Appends (or prepends) an item to the independent inter-session channel and persists it. */
  private enqueueInterSession(live: Live, item: QueuedPrompt, front = false): void {
    live.pendingInterSession = front
      ? [item, ...live.pendingInterSession]
      : [...live.pendingInterSession, item]
    this.persist(live)
    this.touch(live.id)
  }

  /** Schedules delivery of pending inter-session items with short micro-batch coalescing. */
  private scheduleInterSessionDelivery(live: Live, immediate = false): void {
    if (this.stopped || live.closing || live.removing || live.pendingInterSession.length === 0) {
      return
    }
    if (immediate) {
      if (live.interSessionTimer) {
        clearTimeout(live.interSessionTimer)
        live.interSessionTimer = null
      }
      queueMicrotask(() => {
        void this.flushInterSession(live)
      })
      return
    }
    if (live.interSessionTimer) return
    const delayMs = canSend(live.thread.session.status) ? 25 : 80
    live.interSessionTimer = setTimeout(() => {
      live.interSessionTimer = null
      void this.flushInterSession(live)
    }, delayMs)
    live.interSessionTimer.unref?.()
    this.refreshRelease(live)
  }

  /**
   * Starts a new turn from the next pending inter-session batch when the session is idle,
   * independent of `queuePaused` or user-queued prompts. Returns true if a turn was started.
   */
  private drainInterSessionSync(live: Live): boolean {
    if (
      this.stopped ||
      live.closing ||
      live.removing ||
      live.deliveringInterSession ||
      live.pendingInterSession.length === 0 ||
      !this.deps.agents.has(live.record.agentId) ||
      this.deps.agents.isDisabled(live.record.agentId) ||
      !canSend(live.thread.session.status) ||
      this.waitsForWorktree(live)
    ) {
      return false
    }
    if (live.interSessionTimer) {
      clearTimeout(live.interSessionTimer)
      live.interSessionTimer = null
    }
    const batch = this.takeInterSessionBatch(live)
    if (batch.length === 0) return false
    if (isContextWindowFull(live.thread.session.usage) && this.canAutoCompact(live)) {
      this.startAutoCompact(live, { chosenInterSession: true })
      return true
    }
    const batchIds = new Set(batch.map((item) => item.id))
    const bot = batch[0]!.from?.bot
    const plan = bot ? this.botTurnPlan(live, bot.level) : null
    if (bot && plan === null) {
      // The agent or its modes changed since the Bot sent it: nothing can hold it to its level.
      live.pendingInterSession = live.pendingInterSession.filter((item) => !batchIds.has(item.id))
      this.persist(live)
      this.deps.diagnostics.log(
        'warn',
        `Dropped a Bot's message to session ${live.id}: its agent has no mode narrow enough.`,
      )
      return this.drainInterSessionSync(live)
    }
    live.pendingInterSession = live.pendingInterSession.filter((item) => !batchIds.has(item.id))
    if (plan && plan.mode !== null) {
      this.persist(live)
      void this.startBotTurn(live, batch[0]!, plan)
      return true
    }
    live.used = true
    live.userTurn = false
    const now = this.now()
    let lastEntryId: string | null = null
    for (const item of batch) {
      lastEntryId = this.addPrompt(live, item.content, now, item.from)
    }
    const wireContent = this.interSessionWireContent(batch)
    this.persist(live)
    this.startTurn(live, wireContent, now, lastEntryId, null, true)
    return true
  }

  /**
   * Steers an inter-session batch directly into a running turn. Keeps each report/message as its
   * own thread entry while sending a single coalesced wire prompt, and never skips user questions.
   */
  private async steerInterSessionBatch(
    live: Live,
    batch: readonly QueuedPrompt[],
  ): Promise<'injected' | 'promptRequired'> {
    if (!live.turn || live.turn.ended || !live.connection) return 'promptRequired'
    const fromWaiting = live.thread.session.waitingBackground === true
    const wireContent = this.interSessionWireContent(batch)
    const resolved = await this.resolveAttachments(live, wireContent)
    if (!live.turn || live.turn.ended || !live.connection) return 'promptRequired'
    if (fromWaiting && !live.turn.settledByWait) {
      this.emitWaitingTurnEnd(live, live.turn, this.now())
    }
    const outcome = await live.connection.steer(live.record.acpSessionId, resolved.wire, {
      interSession: true,
    })
    if (outcome === 'promptRequired') return 'promptRequired'
    const batchIds = new Set(batch.map((item) => item.id))
    live.pendingInterSession = live.pendingInterSession.filter((item) => !batchIds.has(item.id))
    const now = this.now()
    let lastEntryId: string | null = null
    for (const item of batch) {
      const entry: ThreadEntry = {
        kind: 'user',
        id: this.nextId(live),
        content: item.content,
        at: now,
        ...(fromWaiting ? {} : { steered: true as const }),
        ...(item.from ? { from: item.from } : {}),
      }
      this.emit(live, [{ op: 'entry.add', entry }])
      this.keepOrigin(live, entry)
      lastEntryId = entry.id
      if (
        live.turn &&
        !live.turn.ended &&
        live.record.startedBy &&
        item.from?.sessionId === live.record.startedBy &&
        item.from.report !== false
      ) {
        live.turn.reportEntryId = entry.id
      }
    }
    this.commitAttachments(live, resolved)
    if (resolved.ids.length > 0) void this.deps.attachments?.release(resolved.ids)
    live.interruptibleWaits.clear()
    if (fromWaiting && live.turn && !live.turn.ended) {
      live.turn.entryId = lastEntryId
      live.turn.content = wireContent
      live.turn.written = resolved.written
      live.turn.segmentStartedAt = now
      live.turn.settledByWait = false
      live.turn.waitingTurnEndId = null
      live.turn.hadOutput = false
      live.userTurn = false
    }
    this.stopSuggesting(live.id)
    this.update(live, {
      ...(live.thread.session.suggestion ? { suggestion: null } : {}),
      ...(fromWaiting
        ? {
            waitingBackground: false,
            turnStartedAt: now,
            turnStartUsed: knownUsed(live.thread.session.usage),
            updatedAt: now,
          }
        : live.thread.session.waitingBackground
          ? { waitingBackground: false }
          : {}),
    })
    this.persist(live)
    this.touch(live.id)
    return 'injected'
  }

  /** Flushes pending inter-session reports/messages via idle turn start or live steering. */
  private async flushInterSession(live: Live): Promise<void> {
    if (live.interSessionTimer) {
      clearTimeout(live.interSessionTimer)
      live.interSessionTimer = null
    }
    if (
      this.stopped ||
      live.closing ||
      live.removing ||
      live.deliveringInterSession ||
      live.pendingInterSession.length === 0
    ) {
      return
    }
    if (this.drainInterSessionSync(live)) return
    if (!this.canSteerInterSession(live)) return
    const batch = this.takeInterSessionBatch(live)
    // A Bot's message never joins the user's turn; it waits for a turn of its own.
    if (batch.length === 0 || batch[0]!.from?.bot) return
    live.deliveringInterSession = true
    let outcome: 'injected' | 'promptRequired' = 'promptRequired'
    try {
      outcome = await this.steerInterSessionBatch(live, batch)
    } catch (error) {
      if (isContextOverflowError(error)) {
        if (this.canAutoCompact(live)) {
          try {
            const compactOutcome = await this.steerAutoCompact(live)
            if (compactOutcome === 'promptRequired' && canSend(live.thread.session.status)) {
              this.startAutoCompact(live, { chosenInterSession: true })
            }
          } catch (compactError) {
            this.settleWedgedOverflowWait(live, compactError, true)
          }
        } else {
          this.settleWedgedOverflowWait(live, error, live.contextOverflowCompactTried)
        }
        return
      }
      this.deps.diagnostics.log(
        'warn',
        `Could not steer inter-session batch into ${live.id}: ${(error as Error).message}`,
      )
    } finally {
      live.deliveringInterSession = false
    }
    if (live.pendingInterSession.length === 0) return
    if (outcome === 'promptRequired') {
      if (canSend(live.thread.session.status)) this.drainInterSessionSync(live)
      return
    }
    if (canSend(live.thread.session.status) || this.canSteerInterSession(live)) {
      this.scheduleInterSessionDelivery(live)
    } else {
      this.refreshRelease(live)
    }
  }

  /**
   * Prompts a session the caller started via the independent inter-session channel:
   * sends immediately when idle, steers directly into a running turn when the agent supports
   * steering (without touching the user's composer queue or blocking on `queuePaused`), and
   * otherwise buffers in `pendingInterSession` (interrupting when `now` is set).
   * Unlike a message from the user, this brings an archived session back.
   */
  async sendFromTool(
    sessionId: string,
    text: string,
    from: FromSession | undefined,
    now: boolean,
  ): Promise<ToolDelivery> {
    const content: UserContent[] = [{ type: 'text', text }]
    await this.unarchive(sessionId)
    const live = await this.revive(sessionId)
    const effectiveFrom =
      from ??
      (live.record.origin === 'bot_work' && live.record.bot
        ? this.botWorkFromSession(live.record.bot)
        : undefined)
    const { status } = live.thread.session
    const working = status === 'running' || status === 'awaiting_permission'
    if (!canSend(status) && !working) throw busyError(status)
    if (canSend(status) && !this.waitsForWorktree(live) && live.pendingInterSession.length === 0) {
      this.sendPrompt(
        live,
        content,
        effectiveFrom,
        undefined,
        undefined,
        undefined,
        undefined,
        true,
      )
      return { delivered: 'sent' }
    }
    const item: QueuedPrompt = {
      id: randomUUID(),
      content,
      at: this.now(),
      ...(effectiveFrom ? { from: effectiveFrom } : {}),
    }
    if (canSend(status) && !this.waitsForWorktree(live)) {
      this.enqueueInterSession(live, item, now)
      if (this.drainInterSessionSync(live)) {
        const stillPending = live.pendingInterSession.some((pending) => pending.id === item.id)
        return stillPending ? { delivered: 'queued' } : { delivered: 'sent' }
      }
      return { delivered: 'queued' }
    }
    // Working session: try direct steering on the independent inter-session channel first.
    if (this.canSteerInterSession(live)) {
      this.enqueueInterSession(live, item, now)
      live.deliveringInterSession = true
      let outcome: 'injected' | 'promptRequired'
      try {
        outcome = await this.steerInterSessionBatch(live, [item])
      } catch (error) {
        const reason = (error as Error).message
        this.deps.diagnostics.log('warn', `Could not send a session's message now: ${reason}`)
        return { delivered: 'queued', ...(now ? { reason } : {}) }
      } finally {
        live.deliveringInterSession = false
      }
      if (outcome === 'injected') {
        if (live.pendingInterSession.length > 0) this.scheduleInterSessionDelivery(live)
        return { delivered: 'steered' }
      }
      // The turn ended right as we tried to steer; send immediately if the session is now idle.
      if (canSend(live.thread.session.status) && this.drainInterSessionSync(live)) {
        const stillPending = live.pendingInterSession.some((pending) => pending.id === item.id)
        if (!stillPending) return { delivered: 'sent' }
      }
      return { delivered: 'queued', ...(now ? { reason: 'its turn was ending' } : {}) }
    }
    this.enqueueInterSession(live, item, now)
    if (!now) {
      if (live.deliveringInterSession) this.scheduleInterSessionDelivery(live, true)
      return { delivered: 'queued' }
    }
    if (!live.turn || live.turn.ended) {
      if (canSend(live.thread.session.status) && this.drainInterSessionSync(live)) {
        const stillPending = live.pendingInterSession.some((pending) => pending.id === item.id)
        if (!stillPending) return { delivered: 'sent' }
      }
      return { delivered: 'queued', reason: 'its turn was ending' }
    }
    // Non-steering agent or blocking wait with `now: true`: interrupt so this message goes next.
    live.sendNextInterSession = true
    try {
      await this.cancel(live.id)
      return { delivered: 'interrupted' }
    } catch (error) {
      live.sendNextInterSession = false
      const reason = (error as Error).message
      this.deps.diagnostics.log('warn', `Could not send a session's message now: ${reason}`)
      return { delivered: 'queued', reason }
    }
  }

  /**
   * A Bot's message to one of the user's own sessions. It never steers into or stops the user's
   * turn: it starts a turn of its own once the session is idle, at the lower of the Bot's level
   * and the session's mode, which Kettu holds by switching the session to an asking mode for that
   * turn and putting the user's mode back after it.
   */
  async sendFromBot(sessionId: string, text: string, from: FromSession): Promise<ToolDelivery> {
    const bot = from.bot
    if (!bot) throw invalidParams('A Bot message needs its Bot.')
    const record = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    if (!record) throw notFound(`Session ${sessionId} was not found.`)
    if (record.bot || record.origin !== 'user') {
      throw new HostError('restricted', "A Bot can write only into the user's own sessions.")
    }
    if (this.isArchived(record)) {
      throw new HostError('restricted', 'A Bot cannot write into an archived session.')
    }
    const live = await this.revive(sessionId)
    const { status } = live.thread.session
    const working = status === 'running' || status === 'awaiting_permission'
    if (!canSend(status) && !working) throw busyError(status)
    if (this.botTurnPlan(live, bot.level) === null) {
      throw new HostError(
        'restricted',
        `Kettu cannot hold ${this.deps.agents.name(record.agentId)} to this Bot's level in this session, since its mode goes further than the Bot may. The user can lower the session's mode or widen the Bot's grant.`,
      )
    }
    const item: QueuedPrompt = {
      id: randomUUID(),
      content: [{ type: 'text', text }],
      at: this.now(),
      from,
    }
    this.enqueueInterSession(live, item)
    if (this.drainInterSessionSync(live)) {
      const stillPending = live.pendingInterSession.some((pending) => pending.id === item.id)
      return stillPending ? { delivered: 'queued' } : { delivered: 'sent' }
    }
    return { delivered: 'queued' }
  }

  /**
   * How a Bot's turn at `level` runs in the session now: as it is, or in `mode` with Kettu
   * answering inside `scope`; null when the agent has no mode narrow enough.
   */
  private botTurnPlan(
    live: Live,
    level: BotGrantLevel,
  ): { optionId: string; mode: string; scope: PermissionScope | null } | { mode: null } | null {
    const config = live.thread.session.config
    const restore = live.record.botTurnRestore
    // While a Bot's lowered mode is still set, the user's own mode is the one to compare with.
    const userConfig = restore
      ? config.map((option) =>
          option.id === restore.optionId ? { ...option, value: restore.value } : option,
        )
      : config
    const turn = botTurnLevel(level, this.starterRankFromConfig(live.record.agentId, userConfig))
    if (!turn.lowers || turn.level === 'full') return { mode: null }
    const agentId = live.record.agentId
    const asking = askingModeForScope(agentId, scopeLevelOf(turn.level))
    const option = config.find(
      (candidate) => candidate.category === 'mode' && candidate.type === 'select',
    )
    if (asking === null || !option || !option.choices?.some((c) => c.value === asking)) {
      return null
    }
    return {
      optionId: option.id,
      mode: asking,
      scope: BOT_GATED_HARNESSES.has(harnessOf(agentId)) ? scopeOfLevel(turn.level) : null,
    }
  }

  /** Starts a Bot's queued message once its narrower mode is set; puts it back on a failure. */
  private async startBotTurn(
    live: Live,
    item: QueuedPrompt,
    plan: { optionId: string; mode: string; scope: PermissionScope | null },
  ): Promise<void> {
    const option = live.thread.session.config.find((candidate) => candidate.id === plan.optionId)
    const userValue =
      live.record.botTurnRestore?.value ?? (typeof option?.value === 'string' ? option.value : null)
    live.deliveringInterSession = true
    let ok = userValue !== null
    try {
      // A put-back still on its way is serialized before this, so it is set again after it.
      if (ok && (option?.value !== plan.mode || live.record.botTurnRestore)) {
        await this.setConfigOptionInternal(live.id, plan.optionId, plan.mode, { remember: false })
      }
    } catch (error) {
      ok = false
      this.deps.diagnostics.log(
        'warn',
        `Could not lower session ${live.id} for a Bot's message: ${(error as Error).message}`,
      )
    } finally {
      live.deliveringInterSession = false
    }
    if (this.live.get(live.id) !== live || live.closing || live.removing) return
    if (ok && userValue !== null && userValue !== plan.mode) {
      live.record.botTurnRestore = { optionId: plan.optionId, value: userValue, applied: plan.mode }
    }
    if (!ok || !canSend(live.thread.session.status)) {
      // Something else took the session first; the message waits for its next idle moment.
      this.enqueueInterSession(live, item, true)
      if (!ok) {
        this.restoreBotMode(live)
        // The user's own queue is not held up by a Bot's message that could not start.
        if (canSend(live.thread.session.status)) this.drainQueue(live)
      }
      return
    }
    live.routineScope = plan.scope
    live.botTurn = true
    live.used = true
    live.userTurn = false
    const now = this.now()
    const entryId = this.addPrompt(live, item.content, now, item.from)
    this.persist(live)
    this.startTurn(live, item.content, now, entryId, null, true)
  }

  /** Ends a Bot's turn: its scope goes at once, and the user's mode comes back. */
  private endBotTurn(live: Live): void {
    if (live.botTurn) {
      live.botTurn = false
      live.routineScope = null
    }
    // After the caller marks the session idle; a closing session keeps it for its next turn's end.
    if (live.record.botTurnRestore && !live.closing && !live.removing) {
      queueMicrotask(() => {
        if (this.live.get(live.id) === live && !live.closing) this.restoreBotMode(live)
      })
    }
  }

  /** Puts back the user's mode a Bot's turn lowered, unless the user changed it since. */
  private restoreBotMode(live: Live): void {
    const restore = live.record.botTurnRestore
    // Another Bot turn is being set up or runs: its own end puts the mode back.
    if (!restore || live.botTurn || live.deliveringInterSession) return
    const forget = () => {
      if (live.record.botTurnRestore !== restore) return
      delete live.record.botTurnRestore
      this.persist(live)
    }
    const option = live.thread.session.config.find((candidate) => candidate.id === restore.optionId)
    if (option?.value !== restore.applied) {
      forget()
      return
    }
    void this.setConfigOptionInternal(live.id, restore.optionId, restore.value, { remember: false })
      .then(forget)
      .catch((error: unknown) => {
        // Kept for the next turn's end; until then the session stays in the narrower mode.
        this.deps.diagnostics.log(
          'warn',
          `Could not put back session ${live.id}'s mode after a Bot's turn: ${(error as Error).message}`,
        )
      })
  }

  /**
   * Stops a session's active turn and clears its queued turns via the host cancellation path.
   * When `cascade` is true, also stops nested native subagents, descendant Kettu sessions, and
   * running background tasks so a subsequent `archive_session` succeeds immediately.
   */
  async stopFromTool(sessionId: string, cascade = true): Promise<ToolStopResult> {
    const record = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    if (!record) {
      return {
        stoppedTurn: false,
        clearedQueue: 0,
        stoppedSubagents: [],
        stoppedSessions: [],
        stoppedTasks: [],
        alreadyIdle: true,
      }
    }

    const stoppedSubagents: StoppedSessionRef[] = []
    const stoppedSessions: StoppedSessionRef[] = []
    const stoppedTasks: string[] = []
    let clearedQueue = 0

    const descendants = cascade ? this.cascadeDescendants(sessionId) : []
    const subagentRecords = descendants.filter((item) => item.origin === 'subagent')
    const childSessionRecords = descendants.filter((item) => item.origin !== 'subagent')
    const stoppedSessionIds = new Set<string>([
      sessionId,
      ...childSessionRecords.map((item) => item.id),
    ])

    // Invalidate any in-flight report microtasks and drop already-queued completion reports for
    // stopped sessions so a late report cannot wake the caller after `stop_session`.
    for (const id of stoppedSessionIds) {
      this.reportStopEpoch.set(id, (this.reportStopEpoch.get(id) ?? 0) + 1)
    }
    const starterIds = new Set<string>()
    for (const item of [...childSessionRecords, record]) {
      if (item.startedBy) starterIds.add(item.startedBy)
    }
    for (const starterId of starterIds) {
      this.dropPendingReports(starterId, stoppedSessionIds, null)
    }

    // Clear queued prompts and scheduled continuations first so stopping a turn never
    // immediately drains the next queued prompt.
    for (const item of [...childSessionRecords, record]) {
      clearedQueue += this.clearQueuedForStop(item.id)
    }

    const needsDetach = new Set<string>()
    const stoppedSubagentRoots = new Set<string>()

    if (cascade) {
      // 1. Stop running nested native subagents, deepest first.
      for (const subRecord of subagentRecords) {
        const subLive = this.live.get(subRecord.id)
        if (!subLive) continue
        const subStatus = subLive.thread.session.status
        const running =
          subLive.childRunning ||
          subLive.background ||
          subLive.permissions.size > 0 ||
          waitingCount(subLive) > 0 ||
          WORKING_STATUSES.has(subStatus)
        if (!running) continue

        stoppedSubagents.push({
          id: subLive.id,
          title:
            subLive.thread.session.subagent?.description ??
            sanitizedTitle(subLive.thread.session.title ?? subLive.record.title) ??
            t('session.untitled'),
        })
        const root = this.rootOf(subLive)
        if (root) stoppedSubagentRoots.add(root.id)
        this.clearPermissions(subLive, 'cancelled')
        const canCancel = subLive.thread.session.subagent?.canCancel === true
        if (canCancel && subLive.connection && subLive.record.acpSessionId) {
          await subLive.connection.cancel(subLive.record.acpSessionId).catch((error: unknown) => {
            if (root) needsDetach.add(root.id)
            this.deps.diagnostics.log(
              'warn',
              `Could not cancel subagent ${subLive.id}: ${(error as Error).message}`,
            )
          })
        } else if (root) {
          needsDetach.add(root.id)
        }
        // Converge local subagent state immediately so runningWork() and archive_session() do not
        // stay blocked waiting on an asynchronous or missing agent idle notification.
        if (
          subLive.childRunning ||
          subLive.background ||
          WORKING_STATUSES.has(subLive.thread.session.status)
        ) {
          this.forceSubagentStopped(subLive)
        }
      }

      // 2. Stop descendant Kettu sessions, deepest first.
      for (const childRecord of childSessionRecords) {
        const childLive = this.live.get(childRecord.id)
        if (!childLive) continue
        const childTasks = await this.stopBackgroundForStop(
          childLive,
          stoppedSubagentRoots.has(childLive.id),
          needsDetach,
        )
        stoppedTasks.push(...childTasks)
        const childTurnStopped = await this.stopLiveTurnForStop(childLive, true, needsDetach)
        if (childTurnStopped || childTasks.length > 0) {
          stoppedSessions.push({
            id: childLive.id,
            title:
              childLive.record.customTitle ??
              sanitizedTitle(childLive.thread.session.title ?? childLive.record.title) ??
              t('session.untitled'),
          })
        }
        if (needsDetach.has(childLive.id)) {
          await this.detachAfterCascadeStop(childLive)
          needsDetach.delete(childLive.id)
        }
        if (
          childTasks.length > 0 ||
          childLive.background ||
          childLive.scheduled > 0 ||
          childLive.thread.session.waitingBackground
        ) {
          this.endBackground(childLive)
        }
        this.refreshRelease(childLive)
      }
    }

    // 3. Stop the target session itself.
    const targetLive = this.live.get(sessionId)
    let stoppedTurn = false
    if (targetLive) {
      let targetTasks: string[] = []
      if (cascade) {
        targetTasks = await this.stopBackgroundForStop(
          targetLive,
          stoppedSubagentRoots.has(targetLive.id),
          needsDetach,
        )
        stoppedTasks.push(...targetTasks)
      }
      stoppedTurn = await this.stopLiveTurnForStop(targetLive, cascade, needsDetach)
      if (cascade) {
        if (needsDetach.has(targetLive.id)) {
          await this.detachAfterCascadeStop(targetLive)
          needsDetach.delete(targetLive.id)
        }
        if (
          targetTasks.length > 0 ||
          targetLive.background ||
          targetLive.scheduled > 0 ||
          targetLive.thread.session.waitingBackground
        ) {
          this.endBackground(targetLive)
        }
      }
      this.refreshRelease(targetLive)
    }

    const alreadyIdle =
      !stoppedTurn &&
      clearedQueue === 0 &&
      stoppedSubagents.length === 0 &&
      stoppedSessions.length === 0 &&
      stoppedTasks.length === 0

    return {
      stoppedTurn,
      clearedQueue,
      stoppedSubagents,
      stoppedSessions,
      stoppedTasks,
      alreadyIdle,
    }
  }

  /**
   * Every descendant below `sessionId` linked by `parentId` or `startedBy`, deepest first.
   */
  private cascadeDescendants(sessionId: string): SessionRecord[] {
    const byId = new Map<string, SessionRecord>()
    for (const record of this.records.values()) byId.set(record.id, record)
    for (const live of this.live.values()) byId.set(live.id, live.record)
    const all = [...byId.values()]
    const visited = new Set<string>([sessionId])
    const out: SessionRecord[] = []
    const visit = (parentId: string): void => {
      for (const record of all) {
        if (visited.has(record.id)) continue
        if (record.parentId !== parentId && record.startedBy !== parentId) continue
        visited.add(record.id)
        visit(record.id)
        out.push(record)
      }
    }
    visit(sessionId)
    return out
  }

  /** Clears queued prompts and scheduled continuations on `sessionId`; returns cleared prompt count. */
  private clearQueuedForStop(sessionId: string): number {
    this.dropContinue(sessionId)
    void this.discardHeldUnqueued(sessionId)
    const live = this.live.get(sessionId)
    if (!live) {
      const stored = this.records.get(sessionId)
      const count = stored?.pendingInterSession?.length ?? 0
      if (count > 0 && stored) {
        delete stored.pendingInterSession
        this.saveIndex()
      }
      return count
    }
    const queueCount = live.thread.session.queue.length
    const interCount = live.pendingInterSession.length
    const heldCount = live.heldFirst ? 1 : 0
    const cleared = queueCount + interCount + heldCount
    live.sendNext = false
    live.sendNextInterSession = false
    live.heldFirst = null
    if (live.interSessionTimer) {
      clearTimeout(live.interSessionTimer)
      live.interSessionTimer = null
    }
    if (interCount > 0) live.pendingInterSession = []
    if (queueCount > 0 || live.thread.session.queuePaused) {
      this.update(live, { queue: [], queuePaused: false })
    }
    if (cleared > 0) {
      this.persist(live)
      this.touch(live.id)
    }
    return cleared
  }

  /** Stops running background tasks/commands on a live session and records any that need detach. */
  private async stopBackgroundForStop(
    live: Live,
    hadStoppedSubagents: boolean,
    needsDetach: Set<string>,
  ): Promise<string[]> {
    const stopped: string[] = []
    const tasks = live.thread.session.background ?? []
    const running = tasks.filter((task) => task.status === 'running')
    const stopTask = live.connection?.stopTask
    let listedScheduled = 0
    for (const task of running) {
      if (task.schedule?.mode === 'timer' || task.schedule?.mode === 'cron') listedScheduled++
      stopped.push(task.title)
      const capability = backgroundTaskStopCapability(task)
      const canStopDirectly =
        stopTask !== undefined &&
        (capability === 'native' || capability === 'process_tree') &&
        Boolean(live.record.acpSessionId)
      if (canStopDirectly) {
        await stopTask(live.record.acpSessionId, task.id).catch((error: unknown) => {
          needsDetach.add(live.id)
          this.deps.diagnostics.log(
            'warn',
            `Could not stop background task ${task.id} in ${live.id}: ${(error as Error).message}`,
          )
        })
      } else {
        needsDetach.add(live.id)
      }
    }
    const extraScheduled = Math.max(0, live.scheduled - listedScheduled)
    if (extraScheduled > 0) {
      stopped.push(extraScheduled === 1 ? '1 scheduled job' : `${extraScheduled} scheduled jobs`)
      needsDetach.add(live.id)
    }
    if (
      (live.background || (!live.turn && live.thread.session.waitingBackground === true)) &&
      stopped.length === 0 &&
      !hadStoppedSubagents
    ) {
      stopped.push('background work')
      needsDetach.add(live.id)
    }
    return stopped
  }

  /** Cancels a live session's active turn, waiting requests, or pending first prompt. */
  private async stopLiveTurnForStop(
    live: Live,
    cascade: boolean,
    needsDetach: Set<string>,
  ): Promise<boolean> {
    const hadFirst = live.first !== null
    if (hadFirst) live.first = null
    const activeTurn = live.turn && !live.turn.ended ? live.turn : null
    const hadWaiting = waitingCount(live) > 0
    const wasWorking =
      activeTurn !== null ||
      live.agentTurn ||
      hadFirst ||
      hadWaiting ||
      WORKING_STATUSES.has(live.thread.session.status)
    if (!wasWorking) return false

    if (hadWaiting) this.clearPermissions(live, 'cancelled')
    if (activeTurn) {
      activeTurn.suppressReport = true
      const ended = new Promise<void>((resolve) => activeTurn.ends.push(resolve))
      let cancelFailed = false
      try {
        await this.cancel(live.id)
      } catch (error) {
        cancelFailed = true
        this.deps.diagnostics.log(
          'warn',
          `Could not cancel turn of session ${live.id}: ${(error as Error).message}`,
        )
      }
      if (!activeTurn.ended) {
        if (cancelFailed || activeTurn.fallback === null) {
          if (cascade) needsDetach.add(live.id)
          else live.unansweredCancel = activeTurn
          this.endTurn(live, activeTurn, 'cancelled', null)
        } else {
          await ended
        }
      }
    } else {
      if (
        live.connection &&
        live.record.acpSessionId &&
        (live.agentTurn || live.thread.session.status === 'running')
      ) {
        await live.connection.cancel(live.record.acpSessionId).catch((error: unknown) => {
          this.deps.diagnostics.log(
            'warn',
            `Could not cancel session ${live.id}: ${(error as Error).message}`,
          )
        })
      }
      live.agentTurn = false
      if (WORKING_STATUSES.has(live.thread.session.status)) {
        const now = this.now()
        const workedMs =
          live.thread.session.turnStartedAt !== null
            ? Math.max(0, now - live.thread.session.turnStartedAt)
            : 0
        live.record.lastTurn = { reason: 'cancelled', endedAt: now, workedMs }
        this.update(live, {
          status: 'ready',
          turnStartedAt: null,
          turnStartUsed: null,
          waitingBackground: false,
        })
        this.persist(live)
        this.touch(live.id)
      }
    }
    // Settle any remaining non-blocking permission cards after the turn ends.
    if (waitingCount(live) > 0) this.clearPermissions(live, 'cancelled')
    return true
  }

  /** Converges a stopped native subagent to idle locally so archive checks see it settled. */
  private forceSubagentStopped(child: Live): void {
    const now = this.now()
    const startedAt = child.childStartedAt
    child.childRunning = false
    child.childStartedAt = null
    child.background = false
    child.backgroundListed = false
    child.scheduled = 0
    const info = child.thread.session.subagent ?? {
      description: child.record.description ?? null,
      canCancel: false,
      stateKnown: true,
      stopReason: null,
    }
    const changes: Partial<SessionView> = {
      status: 'ready',
      error: null,
      updatedAt: now,
      subagent: { ...info, stateKnown: true, stopReason: 'cancelled' },
    }
    if (startedAt !== null) {
      this.closeOpenEntries(child)
      this.emit(child, [
        {
          op: 'entry.add',
          entry: {
            kind: 'turn_end',
            id: this.nextId(child),
            stopReason: 'cancelled',
            durationMs: Math.max(0, now - startedAt),
            after: agentEntryBefore(child.thread),
          },
        },
      ])
    }
    this.update(child, changes)
    this.persist(child)
    this.touch(child.id)
  }

  /** Detaches the backing agent connection after a cascade stop when uncancellable work remained. */
  private async detachAfterCascadeStop(live: Live): Promise<void> {
    const runtime = this.deps.agents.runtime(live.record.agentId)
    if (live.connection && runtime?.init.capabilities.closeSession && this.canReopen(live)) {
      await this.detachStale(live)
    }
  }

  /**
   * Tells the session that started this one that a turn it asked for ended: one whose first
   * message (or a steered follow-up prompt) came from it without `report: false`. Not while the
   * session closes, which the user or the host chose.
   */
  private reportTurn(live: Live, turn: Turn, stopReason: StopReason | null): void {
    if (turn.suppressReport) return
    const entryId = turn.reportEntryId ?? turn.entryId
    if (entryId === null || this.stopped || live.closing) return
    const entry = live.thread.byId[entryId]
    if (entry?.kind !== 'user' || !entry.from) return
    // 回报消息本身唤醒的一轮绝不反向回报给回报者，避免会话间双向回报乒乓。
    if (entry.from.ended !== undefined) return
    // 跨主机来源的消息由发起方主机的 SessionDispatcher 负责回报，本机仅直接回报同机源会话。
    if (entry.from.hostId) return
    const starterId = entry.from.sessionId
    if (!starterId || starterId === live.id) return
    if (entry.from.report === false) return
    const agent = this.agentName(live.id)
    const completedAt = this.now()
    const round = turnRoundOf(live.thread, entryId)
    const pos = live.positions.get(entryId)
    const text = reportText(agent, live.id, stopReason, round)
    this.reportsOwed.set(starterId, (this.reportsOwed.get(starterId) ?? 0) + 1)
    const from: FromSession = {
      sessionId: live.id,
      title: this.toolName(live.id),
      ended: {
        agent,
        stopReason,
        ...(round !== undefined ? { round } : {}),
        completedAt,
        entryId,
        ...(pos !== undefined ? { pos } : {}),
      },
    }
    const stopEpoch = this.reportStopEpoch.get(live.id) ?? 0
    const isStillValid = (): boolean => (this.reportStopEpoch.get(live.id) ?? 0) === stopEpoch
    queueMicrotask(() => {
      if (!isStillValid()) {
        const owed = (this.reportsOwed.get(starterId) ?? 1) - 1
        if (owed > 0) this.reportsOwed.set(starterId, owed)
        else this.reportsOwed.delete(starterId)
        this.touch(starterId)
        return
      }
      void this.deliverReport(starterId, text, from, isStillValid)
        .catch((error: unknown) => {
          this.deps.diagnostics.log(
            'warn',
            `Could not report to session ${starterId}: ${(error as Error).message}`,
          )
        })
        .finally(() => {
          const owed = (this.reportsOwed.get(starterId) ?? 1) - 1
          if (owed > 0) this.reportsOwed.set(starterId, owed)
          else this.reportsOwed.delete(starterId)
          this.touch(starterId)
        })
    })
  }

  /** Delivers a structured cross-host completion or failure report to the local origin session. */
  async deliverCrossHostReport(params: {
    originSessionId: string
    targetHostId: string
    targetHostName: string
    targetSessionId: string
    targetTitle: string
    targetAgentName: string
    stopReason: StopReason | null
    round: number
  }): Promise<void> {
    const turnLabel = params.round >= 1 ? `the turn (round ${params.round})` : 'the turn'
    const text =
      params.stopReason === 'cancelled'
        ? `Kettu: ${turnLabel} you asked the ${params.targetAgentName} session ${params.targetSessionId} ` +
          `on host "${params.targetHostName}" (${params.targetHostId}) for was stopped (cancelled; partial/incomplete). ` +
          `Do not treat it as completed or start duplicate follow-up work unless needed; inspect with ` +
          `get_session(host: "${params.targetHostId}", id: "${params.targetSessionId}") if relevant.`
        : `Kettu: ${turnLabel} you asked the ${params.targetAgentName} session ${params.targetSessionId} ` +
          `on host "${params.targetHostName}" (${params.targetHostId}) for ${
            params.stopReason === 'end_turn'
              ? 'has ended'
              : params.stopReason === 'refusal'
                ? 'ended in a refusal'
                : params.stopReason === null
                  ? 'failed'
                  : 'ended at a limit'
          }. Read its reply with get_session(host: "${params.targetHostId}", id: "${params.targetSessionId}").`
    const from: FromSession = {
      sessionId: params.targetSessionId,
      title: params.targetTitle,
      hostId: params.targetHostId,
      hostName: params.targetHostName,
      ended: {
        agent: params.targetAgentName,
        stopReason: params.stopReason,
        round: params.round,
        completedAt: this.now(),
      },
    }
    await this.deliverReport(params.originSessionId, text, from)
  }

  /**
   * Delivers a finished workflow task's final step outcomes and replies back to the originating
   * session over the independent inter-session report channel.
   */
  async deliverWorkflowReport(sessionId: string, text: string, from: FromSession): Promise<void> {
    await this.deliverReport(sessionId, text, from)
  }

  /** Delivers the outcome of work handed to a Bot back to the session that handed it. */
  async deliverBotReport(sessionId: string, text: string, from: FromSession): Promise<boolean> {
    return this.deliverReport(sessionId, text, from)
  }

  /**
   * Delivers a child-session completion report over the independent inter-session channel, never
   * mixing it into the user's composer queue or letting `queuePaused` freeze it. Multiple reports
   * arriving together are coalesced into a single turn or steering injection. An archived session
   * gets none, and exceeding the per-user-turn limit posts one notice and drops later reports.
   */
  private async deliverReport(
    sessionId: string,
    text: string,
    from: FromSession,
    isStillValid?: () => boolean,
  ): Promise<boolean> {
    if (isStillValid && !isStillValid()) return false
    if (!this.has(sessionId) || this.isArchived(this.recordOf(sessionId))) return false
    const sent = this.reportsSent.get(sessionId) ?? 0
    if (sent === PAUSED) return false
    // A limit lowered below what already went pauses at the next report.
    const paused = sent >= this.deps.settings().startedSessions.reports
    const nextSent = paused ? PAUSED : sent + 1
    this.reportsSent.set(sessionId, nextSent)
    const live = await this.revive(sessionId)
    if (isStillValid && !isStillValid()) {
      if (this.reportsSent.get(sessionId) === nextSent) {
        if (sent === 0) this.reportsSent.delete(sessionId)
        else this.reportsSent.set(sessionId, sent)
      }
      return false
    }
    if (this.stopped || live.closing || live.removing || this.isArchived(live.record)) {
      return false
    }
    if (paused) {
      this.emit(live, [
        {
          op: 'entry.add',
          entry: {
            kind: 'notice',
            id: this.nextId(live),
            severity: 'info',
            title: t('notice.reportsPaused.title'),
            description: t('notice.reportsPaused.description', { count: sent }),
            cause: 'reports_paused',
            after: agentEntryBefore(live.thread),
          },
        },
      ])
      this.touch(live.id)
      return false
    }
    const content: UserContent[] = [{ type: 'text', text }]
    const item: QueuedPrompt = { id: randomUUID(), content, at: this.now(), from }
    this.enqueueInterSession(live, item)
    this.scheduleInterSessionDelivery(live)
    return true
  }

  /** Whether the session belongs to an archived project. */
  private isProjectArchived(record: Pick<SessionRecord, 'projectPath' | 'projectOwner'>): boolean {
    const { projectPath } = record
    if (this.deps.scratch.contains(projectPath)) return false
    const { projects, platform } = this.deps
    if (typeof projects.find === 'function') {
      const owner =
        projects.find(projectPath) ??
        (record.projectOwner !== undefined ? projects.findPrimary(record.projectOwner) : undefined)
      return owner?.archivedAt !== undefined
    }
    const owner = projects
      .list()
      .find(
        (project) =>
          samePath(project.path, projectPath, platform) ||
          (project.folders?.some((folder) => samePath(folder, projectPath, platform)) ?? false) ||
          (record.projectOwner !== undefined &&
            samePath(project.path, record.projectOwner, platform)),
      )
    return owner?.archivedAt != null
  }

  /** A message from the user does not bring an archived session back; restoring it does. */
  private refuseIfCannotSend(sessionId: string): void {
    const record = this.recordOf(sessionId)
    if (this.isArchived(record)) throw new HostError('restricted', t('session.archived'))
    if (this.isProjectArchived(record)) {
      throw new HostError('restricted', t('session.projectArchived'))
    }
    if (record.worktree?.removed === 'branch') {
      throw new HostError('restricted', t('session.worktreeGone'))
    }
  }

  // Worktrees.

  private worktreeSummary(worktree: NonNullable<SessionRecord['worktree']>): SessionWorktree {
    const { path, cwd, branch, base, baseOid, repositories } = worktree
    const key = pathKey(path, this.deps.platform)
    const preparing = this.preparing.get(key)
    let state: SessionWorktree['state'] = 'ready'
    if (worktree.removed === 'branch') state = 'gone'
    else if (worktree.removed === 'worktree') state = 'removed'
    else if (preparing) state = preparing.state
    else if (worktree.pending) state = 'setup-failed'
    else if (this.missingWorktrees.has(key)) state = 'missing'
    const failure: WorktreeFailure | undefined =
      preparing?.state === 'setup-failed'
        ? preparing.failure
        : state === 'setup-failed'
          ? { stage: 'setup', exitCode: null, message: t('session.worktreeInterrupted') }
          : undefined
    const kept = this.keptWorktrees.get(key)
    return {
      path,
      ...(cwd !== undefined ? { cwd } : {}),
      branch,
      base,
      baseOid,
      ...(repositories && repositories.length > 0
        ? { repositories: repositories.map((entry) => ({ ...entry })) }
        : {}),
      ...(kept && kept.length > 0 ? { kept: kept.map((entry) => ({ ...entry })) } : {}),
      state,
      ...(failure ? { failure } : {}),
    }
  }

  /** Whether the session's first message, and what follows it, waits for its worktree. */
  private waitsForWorktree(live: Live): boolean {
    const { worktree } = live.record
    if (!worktree || worktree.removed !== undefined) return false
    const key = pathKey(worktree.path, this.deps.platform)
    if (!this.preparing.has(key) && !worktree.pending) return false
    return this.deps.worktrees?.settings(live.record.projectPath).waitForSetup ?? true
  }

  /**
   * The folder to start or resume the session's agent in. A worktree Kettu removed, or one whose
   * folder went away, is made again from its branch first; one whose branch is gone is refused.
   */
  private async cwdOf(live: Live): Promise<string> {
    const { worktree } = live.record
    if (!worktree) return live.record.projectPath
    if (worktree.removed === 'branch') {
      throw new HostError('restricted', t('session.worktreeGone'))
    }
    const targetCwd = worktree.cwd ?? worktree.path
    const key = pathKey(worktree.path, this.deps.platform)
    const there =
      (await isFolder(worktree.path)) &&
      (targetCwd === worktree.path || (await isFolder(targetCwd)))
    if (worktree.removed === undefined && there) {
      this.missingWorktrees.delete(key)
      return targetCwd
    }
    const manager = this.deps.worktrees
    if (!manager) throw new HostError('restricted', t('session.worktreeGone'))
    try {
      await manager.recreate(live.record.projectPath, worktree)
    } catch (error) {
      if (error instanceof HostError && error.code === 'not_found') {
        this.markWorktree(worktree.path, (record) => {
          record.removed = 'branch'
        })
        throw new HostError('restricted', t('session.worktreeGone'))
      }
      throw error
    }
    this.missingWorktrees.delete(key)
    this.markWorktree(worktree.path, (record) => {
      delete record.removed
    })
    return targetCwd
  }

  /** A new worktree for a fork of a session in one, cut from the source's branch; null to share. */
  private async forkWorktree(
    source: SessionRecord,
    mode: 'new' | 'same',
  ): Promise<WorktreeRecord | null> {
    const { worktree } = source
    if (!worktree || mode === 'same') return null
    if (worktree.removed === 'branch') throw new HostError('restricted', t('session.worktreeGone'))
    const manager = this.deps.worktrees
    if (!manager) throw new HostError('restricted', t('session.worktreeGone'))
    return manager.create(source.projectPath, {
      base: `refs/heads/${worktree.branch}`,
      ...(worktree.repositories && worktree.repositories.length > 0
        ? { repositories: worktree.repositories.map((entry) => entry.repo) }
        : {}),
      text: source.customTitle ?? source.title ?? '',
    })
  }

  /** Removes a worktree made for a session that never came to be, when nothing is in it yet. */
  private async discardWorktree(projectPath: string, worktree: WorktreeRecord): Promise<void> {
    const manager = this.deps.worktrees
    if (!manager) return
    try {
      const state = await manager.inspect(projectPath, worktree)
      if (state.uncommitted > 0) return
      if (worktree.repositories && worktree.repositories.length > 0) {
        const byPath = new Map(
          (state.repositories ?? []).map((entry) => [
            pathKey(entry.path, this.deps.platform),
            entry,
          ]),
        )
        const untouched = worktree.repositories.every((entry) => {
          const item = byPath.get(pathKey(entry.path, this.deps.platform))
          return item !== undefined && item.uncommitted === 0 && item.head === entry.baseOid
        })
        if (!untouched) return
      } else if (state.head !== worktree.baseOid) {
        return
      }
      await manager.remove(projectPath, worktree, { branch: 'delete', expected: state })
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not remove the unused worktree ${worktree.path}: ${(error as Error).message}`,
      )
    }
  }

  /** Changes every session record that names the worktree, then saves and announces them. */
  private markWorktree(
    path: string,
    change: (worktree: NonNullable<SessionRecord['worktree']>) => void,
  ): void {
    const key = pathKey(path, this.deps.platform)
    const changed = new Set<string>()
    for (const record of this.allRecords()) {
      if (record.worktree && pathKey(record.worktree.path, this.deps.platform) === key) {
        change(record.worktree)
        changed.add(record.id)
      }
    }
    for (const id of changed) {
      const live = this.live.get(id)
      if (live) this.persist(live)
      else this.saveIndex()
      this.touch(id)
    }
  }

  /** The sessions working in a worktree, by path, live or indexed. */
  worktreeUsers(path: string): SessionRecord[] {
    const key = pathKey(path, this.deps.platform)
    const seen = new Set<string>()
    return this.allRecords().filter((record) => {
      if (seen.has(record.id) || !record.worktree) return false
      seen.add(record.id)
      return pathKey(record.worktree.path, this.deps.platform) === key
    })
  }

  /**
   * Copies the project's local files into the worktree and runs its setup command, then sends the
   * first messages that waited for it. Failure leaves them waiting for a retry or a skip.
   */
  private prepareWorktree(
    projectPath: string,
    worktree: NonNullable<SessionRecord['worktree']>,
  ): void {
    const manager = this.deps.worktrees
    if (!manager) return
    const key = pathKey(worktree.path, this.deps.platform)
    this.markWorktree(worktree.path, (record) => {
      record.pending = true
    })
    void manager.prepare(projectPath, worktree, (next) => {
      if (next.state === 'ready') {
        this.afterBranchName(projectPath, worktree.path, () => {
          this.preparing.delete(key)
          this.markWorktree(worktree.path, (record) => {
            delete record.pending
          })
          this.releaseWorktreeWaiters(worktree.path)
        })
        return
      }
      this.preparing.set(key, next)
      for (const record of this.worktreeUsers(worktree.path)) this.touch(record.id)
    })
  }

  /**
   * Allocates an isolated worktree cut from the repository's default branch for a write-capable
   * Bot work session or Bot routine run; returns undefined when worktrees are unavailable or the
   * folder has no committed Git repository.
   */
  private async createBotWorktree(
    projectPath: string,
    text: string,
  ): Promise<WorktreeRecord | undefined> {
    const manager = this.deps.worktrees
    if (!manager || this.deps.scratch.contains(projectPath)) return undefined
    const worktree =
      typeof manager.createDefault === 'function'
        ? await manager.createDefault(projectPath, { text })
        : await manager.create(projectPath, { text })
    return worktree ?? undefined
  }

  /** Creates a worktree and starts writing its branch name while the caller gets it ready. */
  private async createWorktree(
    projectPath: string,
    request: Parameters<WorktreeManager['create']>[1],
    first: { agentId: AgentId; options?: Record<string, string | boolean> },
    message: UserContent[] | null,
  ): Promise<WorktreeRecord> {
    const manager = this.deps.worktrees
    if (!manager) throw invalidParams(t('session.worktreeNeedsRepo'))
    const worktree = await manager.create(projectPath, request)
    if (
      message &&
      !request.branch?.trim() &&
      this.deps.settings().sessionTitles &&
      manager.settings(projectPath).waitForSetup &&
      titleMessageText(message).trim() !== ''
    ) {
      const target = lightTarget(
        this.deps.settings().lightModel,
        first.agentId,
        this.startModel(first.agentId, first.options ?? {}),
      )
      const naming = new BranchNaming(this.writeBranchSlug(target, message))
      const { type, issue } = request
      this.branchNames.set(pathKey(worktree.path, this.deps.platform), {
        naming,
        values: {
          ...(type === undefined ? {} : { type }),
          ...(issue === undefined ? {} : { issue }),
        },
      })
    }
    return worktree
  }

  /** The slug the agent's hidden session writes for a branch, or null when it writes none. */
  private async writeBranchSlug(
    target: LightTarget,
    message: UserContent[],
  ): Promise<string | null> {
    try {
      const runtime = await this.deps.agents.ensureReady(target.agentId)
      await mkdir(this.deps.reportsDir, { recursive: true })
      return await writeBranchSlug(runtime, {
        dir: this.deps.reportsDir,
        model: target.model,
        message,
        log: (line) => this.deps.diagnostics.log('warn', line),
      })
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `${this.deps.agents.name(target.agentId)}: could not name a branch: ${logText(error)}`,
      )
      return null
    }
  }

  /** The model a new session of the agent starts on with New session's picks, as cached. */
  private startModel(agentId: AgentId, picks: Record<string, string | boolean>): string | null {
    const cached = this.deps.options?.get(agentId)
    const option = cached?.config.find((o) => o.category === 'model' && o.type === 'select')
    if (!cached || !option) return null
    const value = picks[option.id] ?? cached.remembered[option.id] ?? option.value
    return typeof value === 'string' ? value : null
  }

  /**
   * Runs `release`, which sends what waited for the worktree, once its branch has the name its
   * agent wrote or keeps its own: at once when no name is being written.
   */
  private afterBranchName(projectPath: string, path: string, release: () => void): void {
    const worktree = this.branchNames.has(pathKey(path, this.deps.platform))
      ? this.worktreeUsers(path)[0]?.worktree
      : undefined
    if (!worktree) {
      release()
      return
    }
    void this.finishBranchName(projectPath, worktree).then(release)
  }

  private async finishBranchName(projectPath: string, worktree: WorktreeRecord): Promise<void> {
    const key = pathKey(worktree.path, this.deps.platform)
    const entry = this.branchNames.get(key)
    if (!entry) return
    await entry.naming.settle((slug) =>
      this.renameBranch(projectPath, worktree, { ...entry.values, slug }),
    )
    if (this.branchNames.get(key) === entry) this.branchNames.delete(key)
  }

  /** Names the worktree's branch from the slug, for every session in it; never rejects. */
  private async renameBranch(
    projectPath: string,
    worktree: WorktreeRecord,
    values: { slug: string; type?: string; issue?: string },
  ): Promise<void> {
    const manager = this.deps.worktrees
    if (!manager || worktree.removed !== undefined) return
    const { path } = worktree
    try {
      const branch = await manager.renameBranch(projectPath, { ...worktree }, values)
      if (branch === null) return
      worktree.branch = branch
      this.markWorktree(path, (record) => {
        record.branch = branch
      })
    } catch (error) {
      this.deps.diagnostics.log(
        'warn',
        `Could not rename the branch of the worktree ${path}: ${(error as Error).message}`,
      )
    }
  }

  private dropBranchName(path: string): void {
    const key = pathKey(path, this.deps.platform)
    this.branchNames.get(key)?.naming.drop()
    this.branchNames.delete(key)
  }

  /** Sends what waited for the worktree: each session's first message, then its queue. */
  private releaseWorktreeWaiters(path: string): void {
    for (const record of this.worktreeUsers(path)) {
      const live = this.live.get(record.id)
      if (!live) continue
      const first = live.heldFirst
      live.heldFirst = null
      if (first && canSend(live.thread.session.status)) {
        this.startTurn(live, first.content, this.now(), first.entryId, first.portId)
      } else {
        this.drainQueue(live)
      }
      this.touch(live.id)
    }
  }

  /**
   * What removing the session's worktree would lose, and the other sessions that work in it and
   * are not archived, which keep it in use.
   */
  async inspectWorktree(sessionId: string): Promise<WorktreeInspection & { others: string[] }> {
    const record = this.recordOf(sessionId)
    const { worktree } = record
    const manager = this.deps.worktrees
    if (!worktree || worktree.path === '' || !manager) {
      throw notFound(t('session.noWorktree'))
    }
    const state = await manager.inspect(record.projectPath, worktree)
    const others = this.worktreeUsers(worktree.path)
      .filter(
        (user) =>
          user.id !== sessionId &&
          user.origin !== 'subagent' &&
          !this.live.get(user.id)?.prepared &&
          !this.isArchived(user),
      )
      .filter((user) => this.topOf(user).id !== this.topOf(record).id)
      .map((user) => user.id)
    return { ...state, others }
  }

  /**
   * Removes the session's worktree, and its branch when asked and safe, once its sessions' agents
   * have stopped. `expected` is what the user was shown: anything changed since stops it.
   */
  async removeWorktree(
    sessionId: string,
    branch: 'keep' | 'delete',
    expected: WorktreeInspection,
  ): Promise<SessionSummary> {
    const record = this.recordOf(sessionId)
    const { worktree } = record
    const manager = this.deps.worktrees
    if (!worktree || worktree.path === '' || worktree.removed !== undefined || !manager) {
      throw notFound(t('session.noWorktreeToRemove'))
    }
    const users = this.worktreeUsers(worktree.path)
    const preparedUsers: Live[] = []
    const liveUsers: SessionRecord[] = []
    for (const user of users) {
      const live = this.live.get(user.id)
      if (!live) continue
      if (live.prepared) preparedUsers.push(live)
      else liveUsers.push(user)
    }
    await Promise.all(preparedUsers.map((live) => this.dropPrepared(live)))
    await this.closeAll(liveUsers, true)
    manager.stop(worktree.path)
    this.dropBranchName(worktree.path)
    const result = await manager.remove(record.projectPath, worktree, { branch, expected })
    const key = pathKey(worktree.path, this.deps.platform)
    this.preparing.delete(key)
    this.missingWorktrees.delete(key)
    if (result.kept && result.kept.length > 0) {
      const keptKeys = new Set(result.kept.map((entry) => pathKey(entry.path, this.deps.platform)))
      this.keptWorktrees.set(key, result.kept)
      this.markWorktree(worktree.path, (item) => {
        if (item.repositories) {
          item.repositories = item.repositories.filter((entry) =>
            keptKeys.has(pathKey(entry.path, this.deps.platform)),
          )
        }
        delete item.pending
      })
    } else {
      this.keptWorktrees.delete(key)
      this.markWorktree(worktree.path, (item) => {
        item.removed = result.branchDeleted ? 'branch' : 'worktree'
        delete item.pending
      })
    }
    return this.summary(sessionId)
  }

  /**
   * Adds another project repository to a running session's task-folder worktree on the same branch,
   * updates all sessions sharing that worktree, and returns the refreshed summary.
   */
  async addWorktreeRepository(
    sessionId: string,
    repositoryPath: string,
    base?: string,
  ): Promise<SessionWorktree> {
    const record = this.recordOf(sessionId)
    const { worktree } = record
    const manager = this.deps.worktrees
    if (!worktree || worktree.path === '' || worktree.removed !== undefined || !manager) {
      throw notFound(t('session.noWorktree'))
    }
    if (!worktree.repositories || worktree.repositories.length === 0) {
      throw invalidParams(t('worktree.notTaskFolder'))
    }
    const repoCanonical = await this.deps.projects.resolveDirectory(repositoryPath)
    const existing = worktree.repositories.find((entry) =>
      samePath(entry.repo, repoCanonical, this.deps.platform),
    )
    if (existing) return this.worktreeSummary(worktree)

    const owner =
      this.deps.projects.find(record.projectOwner ?? record.projectPath) ??
      (await this.deps.projects.matchRepository(record.projectPath))
    if (!owner) throw notFound(t('project.noProject', { path: record.projectPath }))
    const projectRepos = await this.deps.projects.repositoriesOf(owner)
    const allowed = projectRepos.some(
      (entry) =>
        entry.git &&
        entry.missing !== true &&
        samePath(entry.path, repoCanonical, this.deps.platform),
    )
    if (!allowed) {
      throw invalidParams(t('worktree.repoNotInProject', { path: repositoryPath }))
    }

    const added = await manager.addRepository(
      owner.path,
      record.projectPath,
      cloneWorktreeRecord(worktree),
      repoCanonical,
      base,
    )
    this.keptWorktrees.delete(pathKey(worktree.path, this.deps.platform))
    this.markWorktree(worktree.path, (item) => {
      const list = item.repositories ?? []
      if (!list.some((entry) => samePath(entry.repo, added.repo, this.deps.platform))) {
        item.repositories = [...list, { ...added }]
      }
    })
    return this.worktreeSummary(this.recordOf(sessionId).worktree!)
  }

  /** The top-level session of a sub-session's tree. */
  private topOf(record: SessionRecord): SessionRecord {
    let top = record
    while (top.parentId !== null) {
      const parent = this.live.get(top.parentId)?.record ?? this.records.get(top.parentId)
      if (!parent) break
      top = parent
    }
    return top
  }

  /** Runs a failed or interrupted preparation again. */
  retryWorktreeSetup(sessionId: string): void {
    const record = this.recordOf(sessionId)
    const { worktree } = record
    if (!worktree || worktree.removed !== undefined) throw notFound(t('session.noWorktree'))
    if (this.deps.worktrees?.isPreparing(worktree.path)) return
    this.prepareWorktree(record.projectPath, worktree)
  }

  /** Goes on without the setup command: what waited for it is sent now. */
  skipWorktreeSetup(sessionId: string): void {
    const record = this.recordOf(sessionId)
    const { worktree } = record
    if (!worktree || worktree.removed !== undefined) throw notFound(t('session.noWorktree'))
    this.deps.worktrees?.stop(worktree.path)
    this.afterBranchName(record.projectPath, worktree.path, () => {
      this.preparing.delete(pathKey(worktree.path, this.deps.platform))
      this.markWorktree(worktree.path, (item) => {
        delete item.pending
      })
      this.releaseWorktreeWaiters(worktree.path)
    })
  }

  /** The setup command's output in the session's worktree, whole or from an offset. */
  worktreeSetupLog(sessionId: string, from?: number): SetupLog {
    const { worktree } = this.recordOf(sessionId)
    const log = worktree ? this.deps.worktrees?.setupLog(worktree.path, from) : undefined
    return log ?? { log: '', start: 0, end: 0 }
  }

  /** Marks worktrees whose folders are gone, so their sessions say so; run at load. */
  async checkWorktrees(): Promise<void> {
    const seen = new Set<string>()
    for (const record of this.allRecords()) {
      const { worktree } = record
      if (!worktree || worktree.path === '' || worktree.removed !== undefined) continue
      const key = pathKey(worktree.path, this.deps.platform)
      if (seen.has(key)) continue
      seen.add(key)
      if (await isFolder(worktree.path)) continue
      this.missingWorktrees.add(key)
      await this.deps.worktrees?.prune(record.projectPath, worktree).catch(() => {})
      for (const user of this.worktreeUsers(worktree.path)) this.touch(user.id)
    }
  }

  /** Brings back the archived session at the top of this one's tree, or the session itself. */
  async unarchive(sessionId: string): Promise<void> {
    let record = this.recordOf(sessionId)
    if (record.archivedAt === undefined) {
      while (record.parentId !== null && this.has(record.parentId)) {
        record = this.recordOf(record.parentId)
      }
      if (record.archivedAt === undefined) return
    }
    // An archived chat of a Bot that still keeps it comes back as that chat; any other detaches
    // into a standalone scratch user session, so the Bot's folder never becomes a project.
    if (record.origin === 'bot_main') {
      if (await this.deps.restoreBotChat?.(record.id)) return
      await this.detachBotMainRecordToScratch(record, { unarchive: true })
      return
    }
    // The sidebar lists only active projects, so restore or re-add the owning project if needed.
    const { projectPath } = record
    const { projects, platform } = this.deps
    if (typeof projects.find === 'function') {
      const owner =
        projects.find(projectPath) ??
        (record.projectOwner !== undefined ? projects.findPrimary(record.projectOwner) : undefined)
      if (!owner && !this.deps.scratch.contains(projectPath)) {
        await this.deps.projects.add(projectPath)
      } else if (
        owner &&
        owner.archivedAt !== undefined &&
        typeof projects.unarchive === 'function'
      ) {
        projects.unarchive(owner)
      }
    } else {
      const listed = projects
        .list()
        .some(
          (project) =>
            samePath(project.path, projectPath, platform) ||
            (project.folders?.some((folder) => samePath(folder, projectPath, platform)) ?? false) ||
            (record.projectOwner !== undefined &&
              samePath(project.path, record.projectOwner, platform)),
        )
      if (!listed && !this.deps.scratch.contains(projectPath)) {
        await this.deps.projects.add(projectPath)
      }
    }
    delete record.archivedAt
    this.takeBackSubSessions(record)
    this.saveRecord(record.id)
  }

  markUnread(sessionId: string, unread: boolean): void {
    const record = this.recordOf(sessionId)
    if (!unread) return this.markViewed(sessionId, record)
    // Earlier than any update, so it stays unread after a restart until it is shown.
    record.lastViewedAt = 0
    const live = this.live.get(sessionId)
    if (live) live.unread = true
    this.saveRecord(sessionId)
  }

  private topLevel(sessionId: string): SessionRecord {
    const record = this.recordOf(sessionId)
    if (record.parentId !== null) throw new HostError('restricted', t('session.topLevelOnly'))
    return record
  }

  private saveRecord(sessionId: string): void {
    if (this.records.has(sessionId)) this.saveIndex()
    this.touch(sessionId)
  }

  /** Closes the live sessions of removed and turned-off agents, keeping their index and transcript. */
  async agentsRemoved(agentIds: readonly AgentId[]): Promise<void> {
    const records = [...this.records.values()].filter((record) => agentIds.includes(record.agentId))
    for (const record of records) this.dropContinue(record.id)
    await Promise.all(records.map((record) => this.settled(record.id)))
    for (const live of [...this.live.values()]) {
      if (agentIds.includes(live.record.agentId) && live.prepared) {
        await this.dropPrepared(live, { agentGone: true })
      }
    }
    await this.closeAll(records, true)
  }

  async close(sessionId: string): Promise<void> {
    const record = this.recordOf(sessionId)
    if (record.origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.closesWithParent'))
    }
    await this.settled(sessionId)
    await this.closeAll([...this.descendants(sessionId), record], true)
  }

  /** Waits for a revive, release, or close of the session in progress. */
  private async settled(sessionId: string): Promise<void> {
    while (
      this.reviving.has(sessionId) ||
      this.releasing.has(sessionId) ||
      this.closing.has(sessionId)
    ) {
      await this.reviving.get(sessionId)?.catch(() => {})
      await this.releasing.get(sessionId)
      await this.closing.get(sessionId)
    }
  }

  /**
   * Closes sessions in order; none of them takes updates once this starts. Those `kept` store
   * their threads first; the others are on their way out of the index.
   */
  private async closeAll(records: readonly SessionRecord[], kept: boolean): Promise<void> {
    this.endSide(
      records.map((record) => record.id),
      false,
    )
    const prev = new Map<string, Promise<void>>()
    let finish!: () => void
    const done = new Promise<void>((resolve) => {
      finish = resolve
    })
    const tracked: string[] = []
    for (const record of records) {
      const existing = this.closing.get(record.id)
      if (existing) prev.set(record.id, existing)
      const live = this.live.get(record.id)
      if (live) {
        live.closing = true
        if (!kept) live.removing = true
      }
      if (existing || live) {
        this.closing.set(record.id, done)
        tracked.push(record.id)
      }
    }
    try {
      for (const record of records) {
        const prior = prev.get(record.id)
        if (prior) await prior
        await this.closeOne(record.id, kept)
      }
    } finally {
      for (const id of tracked) {
        if (this.closing.get(id) === done) this.closing.delete(id)
      }
      finish()
    }
  }

  private async closeOne(sessionId: string, kept: boolean): Promise<void> {
    const live = this.live.get(sessionId)
    if (!live) return
    const connection = live.connection
    const stopped = live.turn && !live.turn.ended ? live.turn : null
    if (stopped) {
      await connection?.cancel(live.record.acpSessionId).catch(() => {})
      this.finishTurn(live, stopped, 'cancelled')
      this.reportRun(live, { stopReason: 'cancelled', error: null, usage: null, turn: stopped })
    }
    this.clearPermissions(live, 'cancelled')
    if (kept) this.holdFirst(live)
    const runtime = this.deps.agents.runtime(live.record.agentId)
    if (
      connection &&
      live.record.origin !== 'subagent' &&
      live.record.acpSessionId &&
      runtime?.init.capabilities.closeSession
    ) {
      await connection.closeSession(live.record.acpSessionId).catch((error: unknown) => {
        this.deps.diagnostics.log(
          'warn',
          `session/close failed for ${sessionId}: ${(error as Error).message}`,
        )
      })
    }
    this.endCallsRunningOn(live)
    if (kept) {
      // A renderer still showing it keeps it, closed.
      if (live.thread.session.status !== 'closed') {
        this.update(live, { status: 'closed', turnStartedAt: null, turnStartUsed: null })
      }
      if (live.saved) this.persist(live)
      this.checkpoint(live, { final: true })
    }
    this.dropLive(live)
    this.updateBadge()
    // A session that never reached the index has nothing to come back to.
    if (live.saved) this.touch(sessionId)
    else this.forget(sessionId)
  }

  async delete(sessionId: string): Promise<void> {
    const record = this.recordOf(sessionId)
    if (record.origin === 'subagent') {
      throw new HostError('restricted', t('session.subagent.deletedWithParent'))
    }
    await this.settled(sessionId)
    const all = [...this.descendants(sessionId), record]
    for (const item of all) {
      this.clearContinueTimer(item.id)
      this.continueRetries.delete(item.id)
    }
    await this.closeAll(all, false)
    this.deps.events.ended(all.map((item) => item.id))
    const deleting: {
      item: SessionRecord
      agentId: AgentId
      acpSessionId: string
      runtime: AgentRuntime
    }[] = []
    for (const item of all) {
      if (item.origin === 'subagent') continue
      // Every agent that had the session keeps a session of its own for it.
      const owned = [
        { agentId: item.agentId, acpSessionId: item.acpSessionId },
        ...(item.earlier ?? []),
      ].filter((owner) => owner.acpSessionId !== '')
      for (const { agentId, acpSessionId } of owned) {
        if (!this.deps.agents.has(agentId)) continue
        try {
          const runtime = await this.deps.agents.ensureReady(agentId)
          if (runtime.init.capabilities.deleteSession) {
            deleting.push({ item, agentId, acpSessionId, runtime })
          }
        } catch (error) {
          this.deleteFailed(item, error)
        }
      }
    }
    // The agent deletes the session's log too, so what it holds is counted first.
    await this.deps.usage?.syncAgents([...new Set(deleting.map(({ agentId }) => agentId))])
    for (const { item, acpSessionId, runtime } of deleting) {
      try {
        await runtime.connection.deleteSession(acpSessionId)
      } catch (error) {
        this.deleteFailed(item, error)
      }
    }
    void this.deps.attachments?.release(queuedAttachments(all))
    for (const item of all) this.forget(item.id)
    this.saveIndex()
    this.removeThreads(all.map((item) => item.id))
  }

  private deleteFailed(item: SessionRecord, error: unknown): void {
    this.deps.diagnostics.log(
      'warn',
      `session/delete failed for ${item.id}: ${(error as Error).message}`,
    )
  }

  private removeThreads(sessionIds: string[]): void {
    if (sessionIds.length === 0) return
    this.deps.threads?.remove(sessionIds).catch((error: unknown) => {
      this.deps.diagnostics.log(
        'warn',
        `Could not remove stored threads: ${(error as Error).message}`,
      )
    })
  }

  private forget(sessionId: string, portIds?: readonly string[]): void {
    this.endSide([sessionId], true)
    void this.discardHeldUnqueued(sessionId)
    const record = this.live.get(sessionId)?.record ?? this.records.get(sessionId)
    const known = this.records.delete(sessionId) || this.lastSummaries.has(sessionId)
    this.lastSummaries.delete(sessionId)
    this.missing.delete(sessionId)
    this.watchers.delete(sessionId)
    this.seqs.delete(sessionId)
    this.idleReleased.delete(sessionId)
    this.cleanIdleReleased.delete(sessionId)
    this.configQueues.delete(sessionId)
    this.pullRequestsTold.delete(sessionId)
    this.regeneratingTitles.delete(sessionId)
    this.titleMutationSeq.delete(sessionId)
    if (record?.origin === 'routine') this.deps.routine?.current?.sessionGone(sessionId)
    if (record?.origin === 'task') this.deps.task?.current?.sessionGone(sessionId)
    this.resolveAutoFixTurn(sessionId, { ok: false, error: 'Session closed' })
    let rev: number | undefined
    if (known && !portIds && this.isListedOrigin(record?.origin)) {
      const projectKey = record?.projectPath
        ? pathKey(record.projectPath, this.deps.platform)
        : null
      rev = this.recordRemovalRevision(sessionId, projectKey)
    } else {
      this.summaryRevs.delete(sessionId)
    }
    if (known) this.deps.events.removed(sessionId, portIds, rev)
  }

  /** Clears the index; the agents keep their transcripts. */
  async removeAll(): Promise<void> {
    await Promise.allSettled([...this.reviving.values(), ...this.releasing.values()])
    await Promise.all([...this.live.values()].map((l) => this.dropPrepared(l)))
    const live = [...this.live.values()]
    await this.closeAll(
      live.filter((l) => l.record.origin !== 'subagent').map((l) => l.record),
      false,
    )
    for (const item of live) if (this.live.has(item.id)) this.dropLive(item)
    const ids = new Set([...this.records.keys(), ...this.lastSummaries.keys()])
    for (const id of ids) this.forget(id)
    this.saveIndex()
    this.removeThreads([...ids])
  }

  /**
   * Stops live and prepared sessions belonging to a project while keeping its session index,
   * thread history, and per-session archive state intact.
   */
  async archiveProject(projectPath: string, extraFolders: readonly string[] = []): Promise<void> {
    const primaryKey = pathKey(projectPath, this.deps.platform)
    const keys = new Set([
      primaryKey,
      ...extraFolders.map((folder) => pathKey(folder, this.deps.platform)),
    ])
    const belongs = (item: Pick<SessionRecord, 'projectPath' | 'projectOwner'>): boolean =>
      keys.has(pathKey(item.projectPath, this.deps.platform)) ||
      (item.projectOwner !== undefined &&
        pathKey(item.projectOwner, this.deps.platform) === primaryKey)
    await Promise.all(
      [...this.live.values()]
        .filter((l) => l.prepared && belongs(l.record))
        .map((l) => this.dropPrepared(l)),
    )
    const inProject = this.list().filter((s) => belongs(s))
    await Promise.all(inProject.map((summary) => this.settled(summary.id)))
    const records = inProject
      .map((summary) => this.live.get(summary.id)?.record ?? this.records.get(summary.id))
      .filter((record): record is SessionRecord => record !== undefined)
    if (records.length === 0) return
    await this.closeAll(records, true)
    for (const record of records) this.dropContinue(record.id)
    this.deps.events.ended(records.map((record) => record.id))
  }

  /** Removes a project's sessions from the index, closing live ones first. */
  async removeProject(projectPath: string, extraFolders: readonly string[] = []): Promise<void> {
    const primaryKey = pathKey(projectPath, this.deps.platform)
    const keys = new Set([
      primaryKey,
      ...extraFolders.map((folder) => pathKey(folder, this.deps.platform)),
    ])
    const belongs = (item: Pick<SessionRecord, 'projectPath' | 'projectOwner'>): boolean =>
      keys.has(pathKey(item.projectPath, this.deps.platform)) ||
      (item.projectOwner !== undefined &&
        pathKey(item.projectOwner, this.deps.platform) === primaryKey)
    await Promise.all(
      [...this.live.values()]
        .filter((l) => l.prepared && belongs(l.record))
        .map((l) => this.dropPrepared(l)),
    )
    const inProject = this.list().filter((s) => belongs(s))
    await Promise.all(inProject.map((summary) => this.settled(summary.id)))
    for (const summary of inProject) {
      const live = this.live.get(summary.id)
      if (!live) continue
      live.closing = true
      live.removing = true
    }
    for (const summary of inProject) {
      if (summary.origin === 'user') await this.closeOne(summary.id, false)
    }
    for (const summary of inProject) {
      const live = this.live.get(summary.id)
      if (live) this.dropLive(live)
      this.forget(summary.id)
    }
    this.saveIndex()
    this.removeThreads(inProject.map((summary) => summary.id))
  }

  /**
   * The one-time removal of the sessions New sub-session left with no message, before it opened
   * New session: `removeEmpty`, unless the index records that it ran. The renderer asks for it
   * once it has connected, with `keep`, the sessions that hold an unsent draft.
   */
  removeEmptyOnce(keep: readonly string[] = []): Promise<void> {
    // The run records itself before it removes the threads, so a caller meanwhile waits for it.
    if (!this.emptyRemoval && this.emptySessionsRemovedAt === null && !this.deps.file.readOnly) {
      this.emptyRemoval = this.removeEmpty(new Set(keep))
    }
    return this.emptyRemoval ?? Promise.resolve()
  }

  /**
   * Removes from the index, with their stored threads, the sessions that were in it at launch and
   * hold no message (`mayBeEmpty`, with a stored thread that `holdsNothing`), unless one is in
   * `keep`, in use, or has a sub-session that stays. One whose thread cannot be read stays. The
   * agents' own histories are left alone: the index does not say which sessions Kettu
   * created and which it imported.
   */
  private async removeEmpty(keep: ReadonlySet<string>): Promise<void> {
    const store = this.deps.threads
    if (!store) return
    const candidates = [...this.records.values()].filter(
      (record) => record.origin !== 'routine' && this.atLaunch.has(record.id) && mayBeEmpty(record),
    )
    const empty = new Set<string>()
    await Promise.all(
      candidates.map(async (record) => {
        try {
          const page = await store.page(record.id)
          if (page && this.isCurrent(record, page.head) && holdsNothing(page)) empty.add(record.id)
        } catch (error) {
          this.deps.diagnostics.log(
            'warn',
            `Could not read the thread of session ${record.id}, so it stays: ${(error as Error).message}`,
          )
        }
      }),
    )
    // Checked again after the reads, which a renderer may have used to show or use one.
    const decided = new Map<string, boolean>()
    const removable = (id: string): boolean => {
      const known = decided.get(id)
      if (known !== undefined) return known
      decided.set(id, false) // a loop of parents keeps them all
      const record = this.records.get(id)
      const yes =
        !!record &&
        empty.has(id) &&
        mayBeEmpty(record) &&
        !keep.has(id) &&
        !this.inUse(id) &&
        this.children(id).every((child) => removable(child.id))
      decided.set(id, yes)
      return yes
    }
    const removed = [...empty].filter(removable)
    const records = removed.map((id) => this.records.get(id)!)
    for (const id of removed) this.forget(id)
    this.emptySessionsRemovedAt = this.now()
    this.saveIndex()
    // While the index on disk still lists a session, its empty thread is what lets a later run
    // remove it, so the threads go only once the index is written.
    if (!(await this.deps.file.flushWritten())) {
      // Undone, so a later write in this run does not drop them with their threads still stored.
      for (const record of records) this.records.set(record.id, record)
      this.emptySessionsRemovedAt = null
      this.saveIndex()
      for (const record of records) this.touch(record.id)
      this.deps.diagnostics.log(
        'warn',
        `Could not write the index without ${removed.length} sessions that held no message; they stay listed and the next launch tries again`,
      )
      return
    }
    this.removeThreads(removed)
    this.deps.diagnostics.log(
      'info',
      `Removed ${removed.length} session${removed.length === 1 ? '' : 's'} that held no message; this runs once`,
    )
  }

  /** Live, shown or watched by a port, or being brought back or let go. */
  private inUse(sessionId: string): boolean {
    return (
      this.live.has(sessionId) ||
      this.inFront(sessionId) ||
      this.watchers.has(sessionId) ||
      this.reviving.has(sessionId) ||
      this.releasing.has(sessionId)
    )
  }

  async listImportable(
    agentId: AgentId,
    projectPath: string,
    cursor: string | null,
    allFolders = false,
  ): Promise<{ sessions: ImportableSession[]; nextCursor: string | null }> {
    const canonical = await this.deps.projects.resolveDirectory(projectPath)
    const runtime = await this.deps.agents.ensureReady(agentId)
    if (!runtime.init.capabilities.listSessions) {
      throw new HostError(
        'agent_unavailable',
        t('session.cannotList', { agent: this.deps.agents.name(agentId) }),
      )
    }
    const listAll = allFolders && runtime.init.capabilities.listAllSessions === true
    let page
    try {
      page = await runtime.connection.listSessions(listAll ? null : canonical, cursor)
    } catch (error) {
      throw agentError(error)
    }
    for (const item of page.sessions) this.remember(agentId, item)
    const recent = listAll
      ? new Map<string, { cache: PromptCache | null; held: boolean; last: LastRequest | null }>()
      : await this.outsideStates(
          agentId,
          canonical,
          page.sessions
            .filter((item) => this.isRecent(item.updatedAt))
            .map((item) => item.sessionId),
        )
    return {
      sessions: page.sessions.map((item) => {
        const state = recent.get(item.sessionId)
        const existing = this.findByAcp(agentId, item.sessionId)
        const earlier = existing === undefined && this.takenEarlier(agentId, item.sessionId)
        return {
          acpSessionId: item.sessionId,
          title: sanitizedTitle(item.title),
          updatedAt: item.updatedAt,
          imported: existing !== undefined || earlier,
          ...(item.cwd ? { cwd: item.cwd } : {}),
          ...(existing ? { importedProjectPath: existing.projectPath } : {}),
          ...(state ? { cache: state.cache, held: state.held } : {}),
        }
      }),
      nextCursor: page.nextCursor,
    }
  }

  /** Whether a listed session changed recently enough to have a prompt cache left. */
  private isRecent(updatedAt: string | null): boolean {
    const at = updatedAt ? Date.parse(updatedAt) : NaN
    return Number.isFinite(at) && this.now() - at < OUTSIDE_WINDOW_MS
  }

  /**
   * For Claude Code sessions of `cwd`, the cache their last request left and whether a process
   * outside Kettu still has them open; nothing for another agent's.
   */
  private async outsideStates(
    agentId: AgentId,
    cwd: string,
    ids: readonly string[],
  ): Promise<Map<string, { cache: PromptCache | null; held: boolean; last: LastRequest | null }>> {
    const reader = this.deps.outside
    const states = new Map<
      string,
      { cache: PromptCache | null; held: boolean; last: LastRequest | null }
    >()
    if (!reader || harnessOf(agentId) !== 'claude-code') return states
    const configDir = this.deps.agents.runningConfig(agentId)?.chosen ?? null
    await Promise.all(
      ids.map(async (id) => {
        const [last, holder] = await Promise.all([
          reader.lastRequest(agentId, cwd, id, configDir).catch(() => null),
          reader.holder(agentId, id, configDir).catch(() => null),
        ])
        states.set(id, {
          cache: last ? { lastRequestAt: last.at, ttl: last.ttl } : null,
          held: holder !== null,
          last,
        })
      }),
    )
    return states
  }

  /** Keeps a listed session's title, time and original folder for its import. */
  private remember(agentId: AgentId, item: ListedSession): void {
    const key = `${agentId}\n${item.sessionId}`
    this.listed.delete(key)
    this.listed.set(key, {
      title: item.title,
      updatedAt: item.updatedAt,
      cwd: item.cwd || null,
    })
    if (this.listed.size > LISTED_SESSIONS) {
      this.listed.delete(this.listed.keys().next().value!)
    }
  }

  async importSession(params: {
    agentId: AgentId
    projectPath: string
    acpSessionId: string
    fork?: boolean
  }): Promise<SessionSummary> {
    if (!this.deps.agents.has(params.agentId))
      throw invalidParams(t('agent.unknown', { agent: params.agentId }))
    this.deps.agents.assertEnabled(params.agentId)
    const projectPath = await this.deps.projects.resolveDirectory(params.projectPath)
    const existing = this.findByAcp(params.agentId, params.acpSessionId)
    if (existing && !params.fork) {
      let changed = false
      const live = this.live.get(existing.id)
      const targetChanged = !samePath(existing.projectPath, projectPath, this.deps.platform)
      if (targetChanged) {
        if (existing.origin === 'user' && existing.parentId === null && !existing.worktree) {
          const status = live?.thread.session.status
          if (status === 'running' || status === 'awaiting_permission') {
            throw new HostError(
              'busy',
              t('session.busy', { status: t(`session.status.${status}`) }),
            )
          }
          // Release any live connection tied to the old folder so the next open/turn uses the new cwd.
          if (live) {
            this.release(live, 'reimported')
            await this.releasing.get(existing.id)
          }
          existing.projectPath = projectPath
          const stillLive = this.live.get(existing.id)
          if (stillLive) {
            stillLive.record.projectPath = projectPath
            this.update(stillLive, { projectPath })
            this.checkpoint(stillLive)
          }
          changed = true
        }
      }
      if (existing.archivedAt !== undefined && existing.parentId === null) {
        delete existing.archivedAt
        this.takeBackSubSessions(existing)
        changed = true
      }
      const listed = this.listed.get(`${params.agentId}\n${params.acpSessionId}`)
      if (existing.title === null && listed?.title) {
        existing.title = listed.title
        existing.titleSource = 'agent'
        const stillLive = this.live.get(existing.id)
        if (stillLive) {
          stillLive.record.title = listed.title
          stillLive.record.titleSource = 'agent'
          this.update(stillLive, { title: listed.title })
        }
        changed = true
      }
      if (changed) {
        await this.deps.projects.add(existing.projectPath)
        this.saveIndex()
        this.writeIndexNow()
        this.touch(existing.id)
      }
      return this.summary(existing.id)
    }
    if (this.takenEarlier(params.agentId, params.acpSessionId) && !params.fork) {
      throw new HostError('busy', t('session.alreadyInSession'))
    }
    // A fork reads the session itself and fails when it is gone.
    const found = params.fork
      ? null
      : await this.assertListed(params.agentId, projectPath, params.acpSessionId)
    const claude = harnessOf(params.agentId) === 'claude-code'
    const configDir = this.deps.agents.runningConfig(params.agentId)?.chosen ?? null
    let acpSessionId = params.acpSessionId
    if (params.fork) {
      const runtime = await this.deps.agents.ensureReady(params.agentId)
      if (!runtime.connection.copySession) {
        throw new HostError(
          'agent_unavailable',
          t('session.cannotFork', { agent: this.deps.agents.name(params.agentId) }),
        )
      }
      try {
        acpSessionId = await runtime.connection.copySession(params.acpSessionId, projectPath)
      } catch (error) {
        throw agentError(error)
      }
    } else if (claude) {
      await this.refuseHeld(params.agentId, acpSessionId, configDir)
    }
    // Read from the original: a copy has its history but not its settings rows.
    const last = claude
      ? await this.deps.outside
          ?.lastRequest(params.agentId, projectPath, params.acpSessionId, configDir)
          .catch(() => null)
      : null
    await this.deps.projects.add(projectPath)
    const projectOwner = this.projectOwnerOf(projectPath)
    const listed = found ?? this.listed.get(`${params.agentId}\n${params.acpSessionId}`)
    const now = this.now()
    const updatedAt = listed?.updatedAt ? Date.parse(listed.updatedAt) : NaN
    const outside = last ? outsideValuesOf(last) : null
    const record: SessionRecord = {
      id: randomUUID(),
      agentId: params.agentId,
      acpSessionId,
      projectPath,
      ...(projectOwner ? { projectOwner } : {}),
      title: listed?.title ?? null,
      ...(listed?.title ? { titleSource: 'agent' as const } : {}),
      createdAt: now,
      updatedAt: Number.isFinite(updatedAt) ? updatedAt : now,
      lastViewedAt: now,
      parentId: null,
      origin: 'user',
      description: null,
      branch: null,
      ...(last ? { cache: { lastRequestAt: last.at, ttl: last.ttl } } : {}),
      ...(outside ? { outside } : {}),
      // Claude Code keeps the instructions it recorded outside Kettu, which have nothing of Kettu's.
      ...(claude ? { instructionsAhead: true as const } : {}),
      imported: true,
    }
    this.stampConfig(record)
    this.records.set(record.id, record)
    this.saveIndex()
    this.writeIndexNow()
    this.touch(record.id)
    return this.summary(record.id)
  }

  /**
   * Fails unless the agent lists the session. Agents that can list across folders accept sessions
   * from moved or worktree paths as well as the target project folder.
   */
  private async assertListed(
    agentId: AgentId,
    projectPath: string,
    acpSessionId: string,
  ): Promise<ListedSession> {
    const runtime = await this.deps.agents.ensureReady(agentId)
    if (!runtime.init.capabilities.listSessions) {
      throw new HostError(
        'agent_unavailable',
        t('session.cannotList', { agent: this.deps.agents.name(agentId) }),
      )
    }
    const search = async (cwd: string | null): Promise<ListedSession | null> => {
      const asked = new Set<string | null>()
      let cursor: string | null = null
      // A cursor the agent gives twice would never end.
      while (!asked.has(cursor)) {
        asked.add(cursor)
        const page = await runtime.connection.listSessions(cwd, cursor)
        const found = page.sessions.find((item) => item.sessionId === acpSessionId)
        if (found) return found
        if (page.nextCursor === null) break
        cursor = page.nextCursor
      }
      return null
    }
    try {
      const canListAll = runtime.init.capabilities.listAllSessions === true
      const cachedCwd = this.listed.get(`${agentId}\n${acpSessionId}`)?.cwd ?? null
      if (canListAll && cachedCwd && !samePath(cachedCwd, projectPath, this.deps.platform)) {
        const fromOriginal = await search(cachedCwd)
        if (fromOriginal) {
          this.remember(agentId, fromOriginal)
          return fromOriginal
        }
      }
      const fromProject = await search(projectPath)
      if (fromProject) {
        this.remember(agentId, fromProject)
        return fromProject
      }
      if (canListAll) {
        const fromAny = await search(null)
        if (fromAny) {
          this.remember(agentId, fromAny)
          return fromAny
        }
      }
    } catch (error) {
      throw agentError(error)
    }
    throw notFound(t('session.notInAgent', { agent: this.deps.agents.name(agentId) }))
  }

  /**
   * Refuses a Claude Code session that a process outside Kettu, as in a terminal, has open: two
   * processes writing one transcript tangle it.
   */
  private async refuseHeld(
    agentId: AgentId,
    acpSessionId: string,
    configDir: string | null,
  ): Promise<void> {
    if (!this.deps.outside || acpSessionId === '' || harnessOf(agentId) !== 'claude-code') return
    const holder = await this.deps.outside
      .holder(agentId, acpSessionId, configDir)
      .catch(() => null)
    if (holder) throw new HostError('busy', t('session.heldOutside'))
  }

  // Git.

  gitEvents(sessionId: string, drafts: readonly GitEventDraft[]): void {
    const live = this.live.get(sessionId)
    if (!live) return
    this.emit(
      live,
      drafts.map((draft) => gitPatch(live.thread, draft, () => this.nextId(live, 'g'))),
    )
    const opened = drafts.flatMap((draft) =>
      draft.event === 'pull_request' && GITHUB_PULL_REQUEST_URL.test(draft.url) ? [draft.url] : [],
    )
    const dismissed = dismissedReferenceKeys(live.record)
    const known = live.record.pullRequests ?? []
    const added = opened.filter((url) => {
      if (known.includes(url)) return false
      const key = githubReferenceKey(url)
      return !key || !dismissed.has(key)
    })
    if (added.length > 0) {
      live.record.pullRequests = [...known, ...added].slice(-MAX_SESSION_PULL_REQUESTS)
      this.persist(live)
      this.touch(live.id)
      this.tellPullRequests(live.id, added)
    }
  }

  /**
   * Tells the plugins of a pull request of the session that was opened in it, or whose state or
   * checks changed since they were last told. One read for the first time is only noted: it is
   * not a change.
   */
  private tellPullRequests(sessionId: string, opened: readonly string[] = []): void {
    const live = this.live.get(sessionId)
    const record = live?.record ?? this.records.get(sessionId)
    if (
      !record ||
      record.origin !== 'user' ||
      !this.deps.plugins?.wants('session.pullRequestChanged')
    ) {
      return
    }
    const told = this.pullRequestsTold.get(sessionId) ?? new Map<string, string>()
    this.pullRequestsTold.set(sessionId, told)
    const summary = this.summary(sessionId)
    const git = this.deps.git()
    for (const pr of summary.prs ?? []) {
      const now = `${pr.state ?? ''} ${pr.failing}`
      const before = told.get(pr.url)
      told.set(pr.url, now)
      if (before === now || (before === undefined && !opened.includes(pr.url))) continue
      const [state = '', failing = 'false'] = before?.split(' ') ?? []
      const cached = git?.cachedPullRequest?.(pr.url)
      const failedRuns = cached?.checks.runs
        .filter((run) => run.outcome === 'failed')
        .map((run) => run.name)
      this.deps.plugins.emit('session.pullRequestChanged', summary, {
        pullRequest: {
          url: pr.url,
          owner: pr.owner,
          repo: pr.repo,
          number: pr.number,
          state: pr.state,
          failing: pr.failing,
          ...(cached?.headOid ? { headSha: cached.headOid } : {}),
          ...(failedRuns && failedRuns.length > 0 ? { failedRuns } : {}),
        },
        previous:
          before === undefined
            ? null
            : { state: state === '' ? null : state, failing: failing === 'true' },
      })
    }
  }

  /** Pull requests changed for a project's branches: its rows may show a new badge. */
  pullRequestsChanged(projectPath: string): void {
    for (const summary of this.list(projectPath)) {
      this.touch(summary.id)
      this.tellPullRequests(summary.id)
    }
  }

  /** A pull request was read for the first time or changed: the rows that show it refresh. */
  pullRequestLoaded(url: string): void {
    const git = this.deps.git()
    for (const id of new Set([...this.records.keys(), ...this.live.keys()])) {
      const record = this.live.get(id)?.record ?? this.records.get(id)
      if (!record) continue
      const ofBranch =
        record.branch && git
          ? git.branchPullRequests(record.projectPath).get(record.branch)?.url === url
          : false
      if (ofBranch || record.pullRequests?.includes(url)) {
        this.touch(id)
        this.tellPullRequests(id)
      }
    }
  }

  // For main.

  /** The sessions quitting would stop: a turn runs or waits, or work runs beside one. */
  busy(): BusySession[] {
    const out: BusySession[] = []
    for (const live of this.live.values()) {
      const status = live.thread.session.status
      const turn = status === 'running' || status === 'awaiting_permission'
      // A subagent's work counts with the session that started it.
      const background = live.record.origin === 'subagent' ? null : this.backgroundWork(live)
      if (turn || background) {
        out.push({
          sessionId: live.id,
          agentId: live.record.agentId,
          title: live.record.customTitle ?? live.thread.session.title,
          turnStartedAt: turn ? live.thread.session.turnStartedAt : null,
          background,
        })
      }
    }
    return out
  }

  /**
   * Local recoverable sessions (user, Bot main, and Bot work) actively executing work, awaiting
   * user approval, or waiting on background tasks/subagents right now. Excludes archived sessions,
   * prepared drafts, unsaved sessions, user-cancelled turns, workflow/routine/subagent sessions,
   * and idle ready sessions only holding finished-turn background shell commands.
   */
  activeRunningSnapshots(): RunningSessionSnapshot[] {
    const out: RunningSessionSnapshot[] = []
    for (const live of this.live.values()) {
      if (
        !live.saved ||
        !isRecoverableInterruptedOrigin(live.record.origin) ||
        live.prepared !== null ||
        live.closing ||
        live.removing ||
        live.turn?.cancelRequested ||
        this.isArchived(live.record) ||
        this.isProjectArchived(live.record)
      ) {
        continue
      }
      const { status, waitingBackground, turnStartedAt } = live.thread.session
      const subagents = this.workingSubagents(live)
      const subagentWaiting = subagents.some((item) => item.waiting)
      const subagentRunning = subagents.some((item) => !item.waiting)
      const hasActiveTurn = live.turn !== null || live.agentTurn
      const waitingForUser =
        (hasActiveTurn &&
          (status === 'awaiting_permission' || this.blockingWaitingCount(live) > 0)) ||
        subagentWaiting
      const activeForeground = status === 'running' && waitingBackground !== true && hasActiveTurn
      const activeBackground =
        (status === 'running' && waitingBackground === true) ||
        (!activeForeground && subagentRunning)
      if (!waitingForUser && !activeForeground && !activeBackground) continue
      const snapshotWaitingBackground = !waitingForUser && !activeForeground && activeBackground
      out.push({
        sessionId: live.id,
        startedAt: turnStartedAt ?? live.turn?.startedAt ?? this.now(),
        waitingForUser,
        ...(snapshotWaitingBackground ? { waitingBackground: true } : {}),
      })
    }
    out.sort((a, b) => (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0))
    return out
  }

  /**
   * Local recoverable sessions actively executing work or waiting on background tasks/subagents
   * right now that an immediate update restart would interrupt.
   */
  interruptedByUpdate(): UpdateResumeSession[] {
    return this.activeRunningSnapshots().map(
      ({ sessionId, waitingForUser, waitingBackground }) => ({
        sessionId,
        waitingForUser,
        ...(waitingBackground ? { waitingBackground: true } : {}),
      }),
    )
  }

  private stopRunningHeartbeat(): void {
    if (this.runningHeartbeatTimer !== null) {
      clearInterval(this.runningHeartbeatTimer)
      this.runningHeartbeatTimer = null
    }
  }

  /**
   * Persists the current set of actively running user sessions to `running-sessions.json` so a
   * graceful restart or unexpected crash can be detected on the next launch.
   */
  private syncRunningSnapshot(options: { gracefulShutdown?: boolean; force?: boolean } = {}): void {
    const store = this.deps.runningSessions
    if (!store) return
    const gracefulShutdown = options.gracefulShutdown === true
    if (this.stopped && !gracefulShutdown) return
    // Never overwrite an unconsumed crash/restart snapshot before startup reconciliation reads it.
    if (
      !gracefulShutdown &&
      this.previousRunning !== null &&
      this.previousRunning.sessions.length > 0
    ) {
      return
    }

    const sessions = this.activeRunningSnapshots()
    if (gracefulShutdown || sessions.length === 0) {
      this.stopRunningHeartbeat()
    } else if (this.runningHeartbeatTimer === null && this.timings.runningHeartbeatMs > 0) {
      this.runningHeartbeatTimer = setInterval(() => {
        this.syncRunningSnapshot({ force: true })
      }, this.timings.runningHeartbeatMs)
      this.runningHeartbeatTimer.unref?.()
    }

    const key = JSON.stringify({
      gracefulShutdown,
      sessions: sessions.map((item) => [
        item.sessionId,
        item.waitingForUser,
        Boolean(item.waitingBackground),
      ]),
    })
    if (!options.force && !gracefulShutdown) {
      if (key === this.lastRunningSnapshotKey) return
      if (this.lastRunningSnapshotKey === null && sessions.length === 0) {
        this.lastRunningSnapshotKey = key
        return
      }
    }
    this.lastRunningSnapshotKey = key
    store.save({
      version: 1,
      updatedAt: this.now(),
      gracefulShutdown,
      sessions,
    })
  }

  /**
   * Reconciles running-session snapshots from the previous launch (update restart, graceful
   * quit/restart, or unexpected crash) and flags affected user sessions with a persisted
   * `interrupted` marker. Never auto-sends prompts or silently re-runs interrupted turns.
   */
  async reconcileInterruptedOnStartup(pendingUpdate?: UpdateResumeFile | null): Promise<string[]> {
    if (this.stopped) return []
    const previous = this.previousRunning
    this.previousRunning = null
    const now = this.now()

    const candidates = new Map<string, SessionInterrupted>()
    if (previous && previous.sessions.length > 0) {
      const reason: SessionInterruptedReason = previous.gracefulShutdown ? 'restart' : 'crash'
      const at = previous.updatedAt > 0 ? previous.updatedAt : now
      for (const item of previous.sessions) {
        const waitingBackground = !item.waitingForUser && item.waitingBackground === true
        candidates.set(item.sessionId, {
          at,
          reason,
          ...(item.waitingForUser ? { waitingForUser: true } : {}),
          ...(waitingBackground ? { waitingBackground: true } : {}),
        })
      }
    }

    if (pendingUpdate && pendingUpdate.sessions.length > 0) {
      const updateAt = pendingUpdate.createdAt > 0 ? pendingUpdate.createdAt : now
      const fromVersion = pendingUpdate.fromVersion || undefined
      if (previous?.gracefulShutdown) {
        for (const [id, existing] of candidates) {
          candidates.set(id, {
            ...existing,
            at: updateAt,
            reason: 'update',
            ...(fromVersion ? { fromVersion } : {}),
          })
        }
      }
      for (const item of normalizeUpdateResumeSessions(pendingUpdate.sessions)) {
        const existing = candidates.get(item.sessionId)
        const waitingForUser = item.waitingForUser || existing?.waitingForUser === true
        const waitingBackground =
          !waitingForUser &&
          (item.waitingBackground === true || existing?.waitingBackground === true)
        candidates.set(item.sessionId, {
          at: updateAt,
          reason: 'update',
          ...(waitingForUser ? { waitingForUser: true } : {}),
          ...(waitingBackground ? { waitingBackground: true } : {}),
          ...(fromVersion ? { fromVersion } : {}),
        })
      }
    }

    const marked: string[] = []
    for (const [sessionId, interrupted] of candidates) {
      const record = this.records.get(sessionId)
      if (
        !record ||
        !isRecoverableInterruptedOrigin(record.origin) ||
        this.isArchived(record) ||
        this.isProjectArchived(record)
      ) {
        continue
      }
      record.interrupted = interrupted
      const live = this.live.get(sessionId)
      if (live) {
        this.update(live, { interrupted: { ...interrupted } })
      }
      marked.push(sessionId)
    }

    if (this.deps.runningSessions) {
      const emptyKey = JSON.stringify({ gracefulShutdown: false, sessions: [] })
      this.lastRunningSnapshotKey = emptyKey
      if (
        previous &&
        (previous.sessions.length > 0 || previous.gracefulShutdown || previous.updatedAt > 0)
      ) {
        this.deps.runningSessions.save({
          version: 1,
          updatedAt: now,
          gracefulShutdown: false,
          sessions: [],
        })
        await this.deps.runningSessions.flush()
      }
    }

    if (marked.length > 0) {
      this.saveIndex()
      await this.deps.file.flush()
      for (const sessionId of marked) {
        this.touch(sessionId)
      }
    }

    return marked
  }

  /** Clears any persisted interrupted-by-restart marker on a session. */
  private clearInterrupted(
    sessionId: string,
    options: { save?: boolean; touch?: boolean } = {},
  ): boolean {
    const live = this.live.get(sessionId)
    const record = live?.record ?? this.records.get(sessionId)
    if (!record || record.interrupted === undefined) return false
    delete record.interrupted
    if (live && live.thread.session.interrupted) {
      this.update(live, { interrupted: null })
    }
    if (options.save !== false) {
      this.saveIndex()
      this.writeIndexNow()
    }
    if (options.touch !== false) {
      this.touch(sessionId)
    }
    return true
  }

  /** Dismisses the persisted interrupted-by-restart marker without sending a prompt. */
  dismissInterrupted(sessionId: string): void {
    this.recordOf(sessionId)
    this.clearInterrupted(sessionId)
  }

  /**
   * Explicitly resumes a session interrupted by a host restart, update, or crash.
   * Never invoked automatically on startup — only in response to an explicit user click.
   */
  async resumeInterrupted(
    sessionId: string,
    portId?: string,
    device?: FromDevice,
  ): Promise<{ resumed: boolean }> {
    this.assertRegistered(sessionId)
    const record = this.recordOf(sessionId)
    if (!isRecoverableInterruptedOrigin(record.origin)) {
      throw new HostError('restricted', t('session.subagent.noPrompt'))
    }
    this.refuseIfCannotSend(sessionId)
    if (!record.interrupted || this.resumingInterrupted.has(sessionId)) {
      return { resumed: false }
    }
    this.resumingInterrupted.add(sessionId)
    try {
      const interrupted = record.interrupted
      if (!interrupted) return { resumed: false }
      this.reportsSent.delete(sessionId)
      const live = await this.revive(sessionId)
      if (!live.record.interrupted) return { resumed: false }
      if (
        !canSend(live.thread.session.status) ||
        live.turn !== null ||
        waitingCount(live) > 0 ||
        this.waitsForWorktree(live)
      ) {
        throw busyError(live.thread.session.status)
      }
      const promptText = interruptedResumePrompt(interrupted)
      this.sendPrompt(live, [{ type: 'text', text: promptText }], undefined, portId, device)
      return { resumed: true }
    } finally {
      this.resumingInterrupted.delete(sessionId)
    }
  }

  summaries(): SessionSummary[] {
    return this.list()
  }

  /**
   * Before a clean exit: records any actively running user sessions for restart recovery, pending
   * patches go out, every thread is stored as it stands, and turns are left as they are, but a
   * first message not sent yet waits in its queue. No checkpoint follows.
   */
  shutdown(): void {
    this.syncRunningSnapshot({ gracefulShutdown: true })
    this.stopRunningHeartbeat()
    this.stopped = true
    for (const live of this.live.values()) {
      this.holdFirst(live)
      this.flushPatches(live)
      if (live.turn?.fallback) {
        clearTimeout(live.turn.fallback)
        live.turn.fallback = null
      }
      if (live.releaseTimer) {
        clearTimeout(live.releaseTimer)
        live.releaseTimer = null
      }
      if (live.contextTimer) {
        clearTimeout(live.contextTimer)
        live.contextTimer = null
      }
      if (live.listedTitleTimer) {
        clearTimeout(live.listedTitleTimer)
        live.listedTitleTimer = null
      }
      if (live.interSessionTimer) {
        clearTimeout(live.interSessionTimer)
        live.interSessionTimer = null
      }
      if (live.prepared?.unwatch) {
        live.prepared.unwatch()
        live.prepared.unwatch = null
      }
      this.checkpoint(live, { afterShutdown: true, final: true })
    }
    for (const timer of this.autoFixTurnTimers.values()) clearTimeout(timer)
    this.autoFixTurnTimers.clear()
    for (const resolve of this.autoFixTurnWaits.values()) {
      resolve({ ok: false, error: 'Host shutting down' })
    }
    this.autoFixTurnWaits.clear()
    this.autoFixSessions.clear()
    for (const timer of this.cacheReads.values()) clearTimeout(timer)
    this.cacheReads.clear()
    for (const timer of this.continues.values()) clearTimeout(timer)
    this.continues.clear()
    this.continueRetries.clear()
    for (const sessionId of [...this.unqueuedUndo.keys()]) {
      void this.discardHeldUnqueued(sessionId)
    }
    for (const run of this.sideRuns.values()) run.abort()
    this.sideRuns.clear()
    for (const run of this.suggestRuns.values()) run.abort()
    this.suggestRuns.clear()
    if (this.followTimer) clearInterval(this.followTimer)
    this.followTimer = null
    for (const unsubscribe of this.fileWatchers.splice(0)) unsubscribe()
  }
}

/** A new session or fork deleted, or its project removed, while it started. */
function removedWhileStarting(): HostError {
  return new HostError('not_found', t('session.removedWhileStarting'), {
    reason: REMOVED_WHILE_STARTING,
  })
}

function opensWithCommand(wire: readonly PromptBlock[]): boolean {
  const first = wire[0]
  return first?.type === 'text' && first.text.startsWith('/')
}

/** Whether the patch, applied to `thread`, completes a compaction of the agent's context. */
function compacted(thread: Pick<ThreadState, 'byId'>, patch: Patch): boolean {
  if (patch.op === 'entry.add') {
    return patch.entry.kind === 'compaction' && patch.entry.status === 'completed'
  }
  return (
    patch.op === 'entry.update' &&
    thread.byId[patch.id]?.kind === 'compaction' &&
    'status' in patch.changes &&
    patch.changes.status === 'completed'
  )
}

/** Whether a session in this status takes a prompt: an attached one that is free, or one to attach. */
function canSend(status: SessionStatus): boolean {
  return status === 'ready' || status === 'closed'
}

/** The entries of the tool calls whose commands the session lists as running on past their turn. */
function callsRunningOn(session: SessionView): Set<string> {
  const ids = new Set<string>()
  for (const task of session.background ?? []) {
    if (task.status === 'running' && task.entryId !== undefined) ids.add(task.entryId)
  }
  return ids
}

/** A connection to an agent that reports background tasks and can stop and read them. */
type TaskConnection = AgentConnection & Required<Pick<AgentConnection, 'stopTask' | 'taskOutput'>>

function reportsTasks(connection: AgentConnection): connection is TaskConnection {
  return connection.stopTask !== undefined && connection.taskOutput !== undefined
}

/** 构造默认的请求智能体取消后台定时任务的指令文案。 */
function defaultCancelTaskPrompt(task: BackgroundTaskView): string {
  const detail = task.command && task.command !== task.title ? ` (${task.command})` : ''
  return `Please cancel the scheduled background task "${task.title}"${detail}.`
}

/** JSON-RPC's code for a session the agent does not have. */
const RESOURCE_NOT_FOUND = -32002

/** The agent does not have the session it was asked to resume. */
export function unknownSession(error: AgentRequestError): boolean {
  return error.code === RESOURCE_NOT_FOUND
}

/** A breakdown stored with the session as its context report, until a read replaces it. */
/** The stored side chat on a view that has one; its route follows the session's agent. */
function storedSide(
  view: SessionView,
  stored: StoredSideChat | null,
): Pick<SessionView, 'sideChat'> {
  if (!view.sideChat || !stored) return {}
  return {
    sideChat: { ...view.sideChat, answerAgent: stored.answerAgent, entries: stored.entries },
  }
}

// An agent in one of these needs the user before it can answer anything.
const UNUSABLE_STATES: ReadonlySet<AgentStatus['state']> = new Set([
  'not-installed',
  'node-missing',
  'node-outdated',
])

/** What a command and a role each added, as one list; null when neither added any. */
function joinNeeds(a: CommandNeeds | null | undefined, b: CommandNeeds | null | undefined) {
  const skills = [...new Set([...(a?.skills ?? []), ...(b?.skills ?? [])])]
  const mcp = [...new Set([...(a?.mcp ?? []), ...(b?.mcp ?? [])])]
  return skills.length + mcp.length > 0 ? { skills, mcp } : null
}

function sessionRole(role: FoundRole): SessionRole {
  return { name: role.ref, title: role.title, instructions: role.instructions }
}

/** Kettu's guide, marked as such, then its memory, role, multi-directory workspace, and Bot context blocks; null when none. */
function kettuAhead(
  guide: string | null,
  memory: string | null,
  role: string | null = null,
  workspace: string | null = null,
  botContext: string | null = null,
): string | null {
  const parts = [
    guide ? `<kettu-guide>\n${guide}\n</kettu-guide>` : null,
    memory,
    role,
    workspace,
    botContext,
  ].filter((part): part is string => part !== null)
  return parts.length > 0 ? parts.join('\n\n') : null
}

const cutAnswer = (text: string): string =>
  text.length > SIDE_ANSWER_CHARS ? text.slice(0, SIDE_ANSWER_CHARS) : text

function storedContext(breakdown: ContextBreakdown | null): Pick<SessionView, 'context'> {
  if (!breakdown) return {}
  const key = `${breakdown.used}/${breakdown.size}`
  return { context: { key, breakdown, loading: false, error: null } }
}

function storedMetrics(
  speed: OutputSpeed | null,
  lastRequest: SessionLastRequest | null,
): Pick<SessionView, 'speed' | 'lastRequest'> {
  return {
    ...(speed ? { speed } : {}),
    ...(lastRequest ? { lastRequest } : {}),
  }
}

/** The number in an entry id such as `e:12`, which the session's new ids count on from. */
function idNumber(id: string): number {
  return Number(/^\w+:(\d+)$/.exec(id)?.[1] ?? 0)
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** A title without the fork suffix the host adds, in any language it writes in. */
export function forkBase(title: string): string {
  const titleMark = '\u0001'
  const numberMark = '\u0002'
  for (const lng of LOCALES) {
    for (const marked of [
      t('session.forkTitle', { lng, title: titleMark }),
      t('session.forkTitleNumbered', { lng, title: titleMark, n: numberMark }),
    ]) {
      const pattern = escapeRegExp(marked).replace(titleMark, '(.+)').replace(numberMark, '\\d+')
      const match = new RegExp(`^${pattern}$`, 's').exec(title)
      if (match) return match[1]!
    }
  }
  return title
}

/** A fork's title: the first one in a project adds "(fork)", the later ones number it. */
export function forkTitle(base: string, taken: ReadonlySet<string>): string {
  const first = t('session.forkTitle', { title: base })
  if (!taken.has(first)) return first
  for (let n = 1; ; n++) {
    const numbered = t('session.forkTitleNumbered', { title: base, n })
    if (!taken.has(numbered)) return numbered
  }
}

/** The last agent message before the turn in progress, or undefined when it is the first turn. */
/** The agent that had the session when `entryId` was written, by the takeovers before it. */
export function writerOf(
  thread: Pick<ThreadState, 'order' | 'byId'>,
  entryId: string,
  firstAgent: AgentId,
): AgentId {
  let agentId = firstAgent
  for (const id of thread.order) {
    if (id === entryId) break
    const entry = thread.byId[id]
    if (entry?.kind === 'takeover') agentId = entry.agentId
  }
  return agentId
}

/** The turns the thread holds before `entryId`, counted by the user's own messages. */
export function turnsBefore(thread: Pick<ThreadState, 'order' | 'byId'>, entryId: string): number {
  let turns = 0
  for (const id of thread.order) {
    if (id === entryId) break
    const entry = thread.byId[id]
    if (entry?.kind === 'user' && !entry.steered) turns++
  }
  return turns
}

export function replyBeforeTurn(thread: Pick<ThreadState, 'order' | 'byId'>): string | undefined {
  let i = thread.order.length - 1
  while (i >= 0) {
    const entry = thread.byId[thread.order[i]!]
    if (entry?.kind === 'user' && !entry.steered) break
    i--
  }
  for (i--; i >= 0; i--) {
    if (thread.byId[thread.order[i]!]?.kind === 'agent') return thread.order[i]
  }
  return undefined
}

/**
 * A fork from a reply's agent message: the thread up to the end of its turn, and the fork point
 * that tells the agent where. Null in the latest turn, where the fork takes the whole session.
 */
export function forkCut(
  thread: Pick<ThreadState, 'order' | 'byId'>,
  entryId: string,
  forcePoint = false,
): { entries: ThreadEntry[]; point: ForkPoint } | null {
  const entry = thread.byId[entryId]
  if (entry?.kind !== 'agent') throw new HostError('invalid_params', t('session.noForkPoint'))
  const at = thread.order.indexOf(entryId)
  let end = at + 1
  while (end < thread.order.length) {
    const next = thread.byId[thread.order[end]!]
    if (next?.kind === 'user' && !next.steered) break
    end++
  }
  // Only the message that ends its reply, since Claude Code's adapter forks at the message itself.
  if (thread.order.slice(at + 1, end).some((id) => thread.byId[id]?.kind === 'agent')) {
    throw new HostError('invalid_params', t('session.noForkPoint'))
  }
  if (end === thread.order.length && !forcePoint) return null
  const messageId = entryMessageId(entryId)
  if (messageId === null) throw new HostError('invalid_params', t('session.noForkPoint'))
  const entries = thread.order.slice(0, end).map((id) => thread.byId[id]!)
  // The adapters fall back to the text, the nth agent message with it, when the id is unknown.
  const occurrence = entries
    .slice(0, at + 1)
    .filter(
      (e) => e.kind === 'agent' && entryMessageId(e.id) !== null && e.markdown === entry.markdown,
    ).length
  return { entries, point: { messageId, text: entry.markdown, occurrence } }
}

/** The plan limit that stopped a session's last turn, and when it carries on; null for none. */
function stepLimit(record: SessionRecord): StepLimit | null {
  const turn = record.lastTurn
  return turn?.reason === 'limit' ? { continuesAt: turn.continuesAt ?? null } : null
}

function turnEndText(stopReason: StopReason): string {
  return t(`attention.turnEnd.${stopReason}`)
}

function busyError(status: SessionStatus): HostError {
  return new HostError('busy', t('session.busy', { status: t(`session.status.${status}`) }))
}

// Something for the user to do rather than a fault, so a warning; the composer offers Retry.
function outOfCreditNotice(
  agent: string,
  config: readonly ConfigOption[],
  message: string,
): {
  severity: 'warning'
  title: string
  description: string
  cause: 'out_of_credit'
  model?: string
} {
  const model = modelOf(config)
  const option = config.find((o) => o.category === 'model')
  const name = model && (option?.choices?.find((c) => c.value === model)?.name ?? model)
  return {
    severity: 'warning',
    title: name
      ? t('notice.outOfCredit.title', { model: name.slice(name.lastIndexOf('/') + 1) })
      : t('notice.outOfCredit.titleNoModel', { agent }),
    description: message,
    cause: 'out_of_credit',
    ...(model ? { model } : {}),
  }
}

function contextOverflowNotice(
  agent: string,
  options: {
    compactSupported: boolean
    compactFailed: boolean
    detail?: string | null
    retryable?: boolean
  },
): {
  title: string
  description: string
  cause?: 'turn_failed'
} {
  const guidance = options.compactFailed
    ? t('notice.contextOverflow.descriptionCompactFailed')
    : options.compactSupported
      ? t('notice.contextOverflow.description')
      : t('notice.contextOverflow.descriptionNoCompact', { agent })
  const detail = options.detail?.trim() ?? ''
  const description =
    detail && detail !== guidance
      ? t('notice.contextOverflow.descriptionWithDetail', { guidance, detail })
      : guidance
  return {
    title: t('notice.contextOverflow.title'),
    description,
    ...(options.retryable ? { cause: 'turn_failed' as const } : {}),
  }
}

// The exit event and the failed prompt race, so both say the same thing. The notice ends the cut
// turn, where the renderer offers to resume it.
function stoppedNotice(
  name: string,
  detail?: AgentExitDetail,
): { title: string; description?: string; cause: 'agent_stopped' } {
  const description = detail ? formatExitReason(detail) : undefined
  return {
    title: t('notice.stopped.title', { agent: name }),
    ...(description ? { description } : {}),
    cause: 'agent_stopped',
  }
}

/**
 * A turn's totals from its counts per model, which hold Claude Code's subagents where its
 * `usage` does not. Reasoning comes from `usage`, since only Codex reports it in both.
 */
function sumModelTokens(models: ModelTokens[], usage: TokenTotals | null): TokenTotals {
  let sum: TokenTotals | null = null
  for (const { tokens } of models) sum = addTokenTotals(sum, { ...tokens, thought: null })
  return { ...sum!, thought: usage?.thought ?? null }
}

/** The session's model option, for an agent that names no model per turn. */
function modelOf(config: readonly ConfigOption[]): string | null {
  const option = config.find((o) => o.category === 'model' && typeof o.value === 'string')
  return typeof option?.value === 'string' ? option.value : null
}

/** Returns confirmed token usage for `turnStartUsed`, omitting pending post-compaction zeroes. */
function knownUsed(usage: SessionView['usage'] | undefined): number | null {
  return usage && !usage.pending ? usage.used : null
}

/** Resolves the session's model id for usage pricing, preferring a choice's explicit `modelId`. */
function usageModelOf(config: readonly ConfigOption[]): string | null {
  const option = config.find((o) => o.category === 'model' && typeof o.value === 'string')
  if (!option || typeof option.value !== 'string') return null
  return option.choices?.find((choice) => choice.value === option.value)?.modelId ?? option.value
}

/**
 * Resolves the normalized main-thread model name for a completed turn, preferring the model
 * reported in `models` when unambiguous, else the selected config option's `modelId` or value.
 */
function resolvedTurnModel(
  config: readonly ConfigOption[],
  models: readonly ModelTokens[],
): string | null {
  const option = config.find((o) => o.category === 'model' && typeof o.value === 'string')
  const configValue = typeof option?.value === 'string' ? option.value : null
  const choiceModelId =
    configValue !== null
      ? (option?.choices?.find((choice) => choice.value === configValue)?.modelId ?? null)
      : null
  const normalizedConfig = normalizeModel(choiceModelId ?? configValue)
  if (models.length === 1) {
    const reported = normalizeModel(models[0]!.model)
    if (reported !== '') return reported
  } else if (models.length > 1) {
    if (normalizedConfig !== '') {
      const matched = models.find((item) => normalizeModel(item.model) === normalizedConfig)
      if (matched) return normalizeModel(matched.model)
    }
    let best: { model: string; input: number } | null = null
    for (const item of models) {
      const name = normalizeModel(item.model)
      if (name === '') continue
      const input = item.tokens.input + (item.tokens.cacheRead ?? 0) + (item.tokens.cacheWrite ?? 0)
      if (!best || input > best.input) best = { model: name, input }
    }
    if (best) return best.model
  }
  return normalizedConfig !== '' ? normalizedConfig : null
}

/**
 * Extracts a reliable measured cache sample for a completed turn from main-thread turn tokens,
 * single-model usage, or a completed in-turn `lastRequest`; returns null when no reliable
 * cache-read reporting is available.
 */
function turnCacheSample(
  turn: Turn,
  session: SessionView,
  tokens: TokenTotals | null,
  models: readonly ModelTokens[],
  now: number,
): CacheSample | null {
  const model = resolvedTurnModel(session.config, models)
  if (tokens && tokens.cacheRead !== null) {
    return cacheSampleOf({
      input: tokens.input,
      cacheRead: tokens.cacheRead,
      cacheWrite: tokens.cacheWrite,
      model,
      at: now,
    })
  }
  if (models.length === 1 && models[0]!.tokens.cacheRead !== null) {
    const single = models[0]!
    return cacheSampleOf({
      input: single.tokens.input,
      cacheRead: single.tokens.cacheRead,
      cacheWrite: single.tokens.cacheWrite,
      model: normalizeModel(single.model) || model,
      at: now,
    })
  }
  const last = session.lastRequest
  if (last && last.at >= turn.startedAt) {
    const hit = cacheHitOf(last)
    if (hit) {
      return cacheSampleOf({
        input: hit.uncachedInput,
        cacheRead: hit.cacheRead,
        cacheWrite: hit.cacheWrite,
        model,
        at: now,
      })
    }
  }
  return null
}

/** Which prepared session a request asks for: the agent, the folder and the parent. */
function preparedKey(params: PrepareParams): string {
  return JSON.stringify([params.agentId, params.projectPath, params.parentId ?? null])
}

/** What a user reads for a value: its name in the session's list, else in the cached one. */
function nameOf(
  option: ConfigOption,
  value: string | boolean,
  cached: readonly ConfigOption[],
): string | boolean {
  if (typeof value === 'boolean') return value
  const choice =
    option.choices?.find((c) => c.value === value) ??
    cached.find((o) => o.id === option.id)?.choices?.find((c) => c.value === value)
  return choice?.name ?? value
}

function replacedNotice(
  replaced: ReplacedValue,
  config: readonly ConfigOption[],
  cached: readonly ConfigOption[],
): StartNotice {
  const { option, wanted } = replaced
  const now = config.find((o) => o.id === option.id) ?? option
  return {
    reason: 'replaced',
    optionId: option.id,
    category: option.category,
    option: option.name,
    type: option.type,
    wanted: nameOf(option, wanted, cached),
    actual: nameOf(now, now.value, cached),
  }
}

/** The id of the permission mode option of a Claude Code or Codex agent; null for any other. */
function modeOptionId(agentId: AgentId): string | null {
  switch (harnessOf(agentId)) {
    case 'claude-code':
      return CLAUDE_OPTION_IDS.mode
    case 'codex':
      return CODEX_MODE_ID
    case 'deepseek':
      return DSH_CONFIG.mode
    case 'antigravity':
      return AGY_MODE_OPTION
    default:
      return null
  }
}

/** The values a prepared session was meant to start with and does not hold, and why. */
function unmetValues(
  wanted: Record<string, string | boolean>,
  own: readonly ConfigOption[],
  config: readonly ConfigOption[],
  cached: readonly ConfigOption[],
): StartNotice[] {
  const out: StartNotice[] = []
  for (const [id, value] of Object.entries(wanted)) {
    const resolved = resolveStartOption(config, id, value, { carryThoughtLevel: false })
    if (resolved) {
      if (resolved.option.value === resolved.value) continue
      out.push({
        reason: isValueOf(resolved.option, resolved.value) ? 'refused' : 'not_offered',
        optionId: resolved.option.id,
        category: resolved.option.category,
        option: resolved.option.name,
        type: resolved.option.type,
        wanted: nameOf(resolved.option, resolved.value, cached),
        actual: nameOf(resolved.option, resolved.option.value, cached),
      })
      continue
    }
    const known = own.find((o) => o.id === id) ?? cached.find((o) => o.id === id)
    if (!known) continue
    if (isInactiveWhenMissing(known, value)) continue
    out.push({
      reason: 'not_offered',
      optionId: id,
      category: known.category,
      option: known.name,
      type: known.type,
      wanted: nameOf(known, value, cached),
      actual: null,
    })
  }
  return out
}

/**
 * Whether a stored thread with 0 entries should be treated as an empty cached replay and re-loaded
 * from the agent instead of rendering a permanently blank thread.
 */
function isEmptyStoredThread(
  record: SessionRecord,
  entriesCount: number,
  nextPos: number,
  older: number | null,
  setAsideCount = 0,
): boolean {
  if (entriesCount > 0 || nextPos > 0 || older !== null || setAsideCount > 0) return false
  if (record.acpSessionId === '') return false
  // 仅登记了元数据的 agy 历史子代理在本地尚无内容条目，点开时应视为空缓存并触发独立懒加载。
  if (record.origin === 'subagent' && harnessOf(record.agentId) === 'antigravity') return true
  if (record.origin !== 'user') return false
  if (
    record.rewound ||
    record.carry ||
    record.queue?.length ||
    record.pendingInterSession?.length
  ) {
    return false
  }
  return (
    record.imported === true ||
    harnessOf(record.agentId) === 'antigravity' ||
    record.titleSource === 'agent' ||
    record.title !== null ||
    record.instructionsAhead === true
  )
}

/**
 * The record of the session whose page a browser call drives: a subagent's own record has no
 * page, so the call uses the top-level session it runs under, which does.
 */
export function sessionWithPage<T extends Pick<SessionRecord, 'id' | 'origin' | 'parentId'>>(
  record: T,
  find: (id: string) => T | undefined,
): T {
  let current = record
  const seen = new Set<string>()
  while (current.origin === 'subagent' && current.parentId !== null && !seen.has(current.id)) {
    seen.add(current.id)
    const parent = find(current.parentId)
    if (!parent) break
    current = parent
  }
  return current
}

/**
 * 1-based round number for `entryId` in `thread`: counts non-steered, non-approval, non-report
 * user turn starts from the beginning of the thread up to and including `entryId`. Returns
 * undefined if `entryId` is not present or no turn start precedes it.
 */
export function turnRoundOf(
  thread: Pick<ThreadState, 'order' | 'byId'>,
  entryId: string,
): number | undefined {
  let round = 0
  for (const id of thread.order) {
    const entry = thread.byId[id]
    if (entry?.kind === 'user' && !entry.steered && !entry.approval && !entry.from?.ended) {
      round++
    }
    if (id === entryId) return round > 0 ? round : undefined
  }
  return undefined
}

/** Whether a thread entry represents real conversation content (message or dispatch card). */
function isConversationEntry(entry: ThreadEntry | undefined): boolean {
  return (
    entry !== undefined &&
    (entry.kind === 'user' || entry.kind === 'agent' || entry.kind === 'bot_dispatch')
  )
}

/** Compares two context breakdowns excluding `observedAt` so identical stale reads are recognized. */
function sameContextBreakdown(a: ContextBreakdown, b: ContextBreakdown): boolean {
  if (a.used !== b.used || a.size !== b.size || a.model !== b.model) return false
  if (a.categories.length !== b.categories.length) return false
  return a.categories.every(
    (category, index) =>
      category.name === b.categories[index]?.name &&
      category.tokens === b.categories[index]?.tokens,
  )
}
