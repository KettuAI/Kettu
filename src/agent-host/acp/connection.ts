// One ACP v1 connection to an agent process, through the official SDK.
//
// The host uses the SDK's `unstable` entrypoint: its client validates every
// `session/update` against the schema of the entrypoint before any handler runs, and the
// stable schema has no `subagent_update` or `session_message`, which sub-sessions need.
// Only the unstable features the architecture allows are used (subagents, the prompt
// response's `usage`, and `session/fork` with its fork point in `_meta`); nothing else
// unstable is advertised or called.

import os from 'node:os'
import { Readable, Writable } from 'node:stream'
import {
  client,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type AgentApp,
  type AnyMessage,
  type AuthMethod,
  type AvailableCommand,
  type ClientConnection,
  type ContentBlock,
  type CreateElicitationResponse,
  type InitializeResponse,
  type McpServer as AcpMcpServer,
  type PromptResponse,
  type RequestPermissionResponse,
  type SessionUpdate,
  type Stream,
  type ToolCallUpdate,
} from '@agentclientprotocol/sdk/unstable'
import type { PlanLimit } from '@shared/agent-host'
import type { ContextBreakdown, ContextEstimates } from '@shared/context'
import { clampConfigThoughtLevel } from '@shared/effort'
import type { Platform } from '@shared/platform'
import { isTransientOrProxyNetworkError } from '../proxy-health'
import {
  harnessOf,
  parseAgyInlineWarning,
  type AgentId,
  type BackgroundTaskView,
  type ConfigOption,
  type Patch,
  type PendingConfig,
  type PermissionOption,
  type TokenTotals,
  type ToolEntry,
} from '@shared/thread'
import {
  AgentRequestError,
  optionAnswer,
  type AgentConnection,
  type AgentInit,
  type AuthMethodInfo,
  type CollectedTurn,
  type CollectOptions,
  type ConnectionHooks,
  type ForkPoint,
  type ListedSession,
  type McpServer,
  type ModelTokens,
  type OpenedSession,
  type PermissionAnswer,
  type PromptBlock,
  ForkSubagentUnsupportedError,
  RewindPointMissingError,
  RewindUnsupportedError,
  type RewindPoint,
  type RewoundSession,
  SideQuestionUnsupported,
  UnsupportedQuestionError,
  type PromptResult,
  type SessionOptions,
  type SessionSetup,
  type SessionTarget,
  type SignInClient,
} from '../connection'
import { agentEntryBefore } from '../artifacts/entries'
import type { LaunchSpec, MovedAccounts } from '../catalog'
import type { AgentTransport, MessageTransport } from '../driver'
import { getEnv, type Env } from '../find-command'
import {
  findCommandRoots,
  findUniqueDirectChild,
  isProcess,
  processControl,
  stopCommandInTree,
  type ProcessControl,
  type ProcessId,
} from '../process-tree'
import { withHome } from '../shell-env'
import {
  AGY_FILE_TOKEN_ENV,
  detectAgyRecentAcpTransientNetworkError,
  isAgyExplicitAuthRejection,
  isAgyTokenRefreshFailure,
  isAgyTransientNetworkError,
} from '../antigravity-token'
import { t } from '../i18n'
import { normalizeLocalPath } from '../paths'
import {
  AgySuggestionStripper,
  type MarkerOutcome,
  type MarkerSuggestStatus,
} from '../next-message-marker'
import { planRevision } from '../plan-revision'
import { base64Size, fileBaseName } from '../replayed-content'
import {
  addEntry,
  addTokenTotals,
  findMessageEntryId,
  findToolEntryId,
  hasToolContent,
  isEntryOccupied,
  isStopReason,
  mergeConfig,
  previewContext,
  type MapperContext,
  type MapperEffect,
  type MapperOutput,
} from '../session-updates'
import { readAgyMcpState } from '../sessions/mcp-bridge-fallback'
import { compareVersions, versionAtLeast } from '../versions'
import {
  ANTIGRAVITY_ACP_USAGE_VERSION,
  ANTIGRAVITY_TIER_VERSION,
  antigravityTier,
  antigravityTierMultiple,
  antigravityTierSignIn,
  parseAntigravityAcpUsage,
} from '../vendor-usage/antigravity'
import { AcpMetrics, type RequestLog } from './acp-metrics'
import { geminiOAuthAuthError, inspectGeminiSavedAuth } from './gemini-auth'
import {
  GOOSE_SESSION_UPDATE,
  KNOWN_UPDATES,
  chunkTokens,
  gooseCallUsage,
  mapAuthStatus,
  mapCommands,
  mapReportedAuthStatus,
  mapConfig,
  mapModelUsage,
  mapPermissionOptions,
  mapPermissionToolCall,
  mapSessionUpdate,
  mapTokenTotals,
} from './mapper'
import {
  AgyRestartState,
  isAgyServerRestartNotice,
  matchesAgyServerRestartUpdate,
} from './agy-server-restart'
export { isAgyServerRestartNotice }
import {
  agyDirectCli,
  createAgySessionCleaner,
  WAIT_EXIT_META,
  type AgySessionCleaner,
} from './agy-clean'
import {
  AgyReplayCompactionState,
  AgyRunningCompacts,
  compactsAgy,
  createAgyCompactionOutput,
  pendingCompactionUsagePatches,
  sentCompact,
} from './agy-compact'
import {
  AgySystemMessageStripper,
  reportAgyStrippedTurn,
  stripAgySystemMessage,
} from './agy-system-message'
import {
  agyInlineMediaBudgetErrorText,
  formatAgyInlineMediaBudgetError,
  isAgyInlineMediaBudgetError,
  rewriteAgyMediaBudgetNotice,
} from './agy-media-budget'
import {
  AGY_TASK_OUTPUT_BYTES,
  agyTaskLogFileFromTaskId,
  findAgyTaskCompletionFromTranscript,
  findAgyTaskLogFromTranscript,
  readFileLogSlice,
  resolveSafeAgyTaskLogFile,
  type AgyTaskTranscriptCompletion,
} from './agy-task-log'
import {
  agyModelOptionOf,
  hasEmptyAgyModelTable,
  isAgyModelOptionId,
  isAgyPoisonedModelError,
  isValidAgyModelId,
  pickFallbackAgyModel,
  sanitizeAgyModelChoices,
  withAgyModelValue,
} from './agy-model'
import {
  approved,
  buildMode,
  currentMode,
  KEEP_PLANNING,
  MODE_OPTION,
  PLAN_MODE,
  planOptions,
  plansAgy,
  planWrite,
} from './agy-plan'
import {
  DEFAULT_OMP_MODE,
  OMP_AUTO_MODE,
  OMP_DEFAULT_MODE,
  OMP_FULL_ACCESS_MODE,
  OMP_MODE_OPTION,
  OMP_PLAN_MODE,
  OMP_SESSION_ALLOW_OPTION_ID,
  OmpSessionGrants,
  evaluateOmpPermission,
  hasNativeOmpFullMode,
  isOmpMode,
  ompPermissionOptions,
  restoreOmpConfig,
  supportsOmpPlanMode,
  withOmpMode,
  type OmpBuildMode,
  type OmpMode,
  type OmpPolicyDecision,
} from './omp-access'
import { removeUnpromptedOmpSession } from '../omp/hidden-session'
import {
  appendOmpModelChange,
  findOmpSessionFile,
  parseOmpModelRestoreError,
  replayOmpLocalHistory,
} from '../omp/session-restore'
import {
  OMP_ELICITATION,
  askOmpInCard,
  describeOmpForm,
  extractOmpPlanWrite,
  parseOmpPlanApproval,
  promptOmpPlanApproval,
} from './omp-elicitation'
import {
  GROK_AUTO_MODE,
  GROK_DEFAULT_MODE,
  GROK_DEFAULT_YOLO_META,
  GROK_FULL_ACCESS_MODE,
  GROK_MODE_OPTION,
  GROK_PLAN_MODE,
  GROK_YOLO_NOTIFY_METHOD,
  grokYoloNotification,
  hasNativeGrokFullMode,
  isGrokMode,
  withGrokMode,
  type GrokMode,
} from './grok-access'
import {
  AGY_PROCESS_LOST_KEY,
  AUTO_MODE,
  FULL_ACCESS,
  HELD_MODE,
  ROUTER_CAPABILITIES_NOTIFICATION,
  SESSION_FLAG_META,
  reportAgyPendingSwitchCancelled,
  reportAgySwitchFailed,
  mergePreservedConfig,
  needsRestore,
  offersFullAccess,
  restoreOrder,
  withAgyModes,
} from './agy-access'
import { AgyAskPolicies, askRulesWin, mustAsk } from './agy-ask-rules'
import { readWindowsEnv, shellKindForPath } from '@shared/windows-shell'
import {
  AgySessionGrants,
  AgyUserAskRules,
  SESSION_ALLOW_OPTION_ID,
  buildSessionGrantOption,
  evaluateAgyPermission,
} from './agy-auto-policy'
import {
  forbidsAutoReviewSessionGrant,
  isHardAutoReviewEscalation,
  readPermissionAutoReview,
} from './agy-auto-review'
import { AgyBackgroundWait, agyTailReader, type AgyTailReader } from './agy-background-wait'
import { agySupportsLazyMcp } from '../tool-gateway'
import { AgyCommands } from './agy-commands'
import {
  AgyContextEstimator,
  agySkillCommandNames,
  readAgyContextSnapshot,
  readAgyMaxGenIdx,
  scanAgySkillsOnDisk,
} from './agy-context'
import {
  AGY_FORK_MIN_VERSION,
  acpDeclaresForkAtMessage,
  isAgyForkInvalidPointError,
  isAgyForkSubagentUnsupportedError,
  isAgyForkUnsupportedError,
} from './agy-fork'
import { AgyMetrics, agyStepReader, type AgyStepReader } from './agy-metrics'
import { systemPromptMeta, takesSystemPromptAppend } from './agy-prompt'
import {
  AGY_ELICITATION,
  askInCard,
  asksQuestions,
  describeAgyForm,
  OpenAsks,
} from './agy-questions'
import { DROID_ELICITATION, askDroidInCard, describeDroidForm } from './droid-questions'
import {
  AgySubagents,
  agyStore,
  agyStoreFile,
  agyStoreFileInGeminiDir,
  followsSubagents,
  isActiveSubagentUpdate,
  PARENT_SESSION_META,
  type AgyStore,
} from './agy-subagents'
import {
  AGY_APP_DATA_DIR_FLAG,
  DEFAULT_AGY_APP_DATA_DIR,
  isSafeAgyAppDataDir,
  listAgySessionsAcrossStores,
  offersSessionArg,
  resolveAgyAppDataDir,
  SESSION_ARGS_META,
} from './agy-store'
import { AgySwarm, stripAgySwarmDeadHint } from './agy-swarm'
import { inferSwarmWorkerRole } from '@shared/swarm'
import {
  AGY_TRANSIENT_NOT_FOUND_CONTINUE_PROMPT,
  AgyNotFoundRetryState,
  isAgyTransientNotFound,
} from './agy-not-found-retry'
import { isAgySessionLoadFallbackError, runAgyResumeOrMutedLoad } from './agy-session-load-fallback'
import {
  AgyStreamRetryWatcher,
  parseAcpRetryUpdate,
  sanitizeModelRetryError,
  type ModelRetryEffect,
} from './agy-stream-retry'
import { addModels, PromptChain, steersAgy, type ChainAnswer } from './agy-steering'
import {
  agyAutoAllowed,
  agyPlanUpdate,
  fromAgy,
  inWholeFile,
  mcpServerNames,
  onAgyOwnFiles,
  permissionMcpTool,
  resolveAgyMcpIdentity,
  titledMcpTool,
  unwrapAgyMcpTool,
  type AgyMcpIdentity,
  type AgyAutoAllow,
} from './agy-tools'
import { fromCodeMode } from './code-mode'
import {
  CODEBUDDY_CLIENT_META,
  codebuddyCallSpeed,
  codebuddyModelSelection,
  fromCodebuddy,
  isCodebuddyModelDependentOption,
  parseCodebuddyContextBreakdown,
  type CodebuddyInitialModel,
  type CodebuddyModelSyncResult,
} from './codebuddy-tools'
import {
  CURSOR_PARAMETERIZED_MODEL_PICKER_META,
  encodeCursorConfigValue,
  normalizeCursorConfig,
  type CursorBooleanSelectEncoding,
} from './cursor-config'
import { runWithCursorWorkspaceTrust } from './cursor-trust'
import { resolveCrowMcpSessionError, type AcpStderrTracker } from './crow-mcp'
import { nameDevinModels } from './devin-models'
import { isQoderAgent, normalizeQoderConfig } from './qoder-config'
import {
  SESSION_MODELS_META,
  mergeHermesModelConfig,
  readHermesConfigOption,
  readHermesSessionModelState,
  sessionModelStateConfigOption,
  withModelChoiceValue,
} from './hermes-config'
import { applySessionModelsMeta, initModelConfig } from './init-models'
import { forkPointMeta, forksAtMessage } from './fork-point'
import {
  describeHiddenDeniedTool,
  hiddenPermissionRecoveryPrompt,
  resolveHiddenPermission,
} from './hidden-permission'
import {
  CODEBUDDY_NO_PERSIST_FLAG,
  closesHidden,
  DELETE_AGAIN_MS,
  hiddenRemoval,
  offersSessionFlag,
  promptsHidden,
  sessionMeta,
  type Removal,
} from './hidden-sessions'
import {
  askedCall,
  mcpNaming,
  ownCall,
  peekAskedCall,
  streamedWrite,
  type McpNaming,
} from './kettu-calls'
import { createKimiGoalTracker, tryDeliverKimiGoalUpdate, type KimiGoalTracker } from './kimi-goal'
import { OmpBackgroundWait } from './omp-background-wait'
import { ownTitles } from './own-titles'
import { applyOpenedProviderModel } from './provider-model'
import { formatRpcErrorMessage } from './rpc-error'
import { devecoSignedOut } from './deveco'
import { DELEGATED_SIGN_IN, delegatedSignInStart, requestUrlElicitation } from './sign-in'

/** A message-level stream to an agent, from a process's stdio or an in-process agent. */
export interface AcpTransport {
  readonly stream: Stream
  close(): void
}

export function processTransport(
  stdin: NodeJS.WritableStream,
  stdout: NodeJS.ReadableStream,
): AcpTransport {
  const stream = ndJsonStream(
    Writable.toWeb(stdin as Writable) as WritableStream<Uint8Array>,
    Readable.toWeb(stdout as Readable) as ReadableStream<Uint8Array>,
  )
  return { stream, close: () => {} }
}

/** Minimal connector accepted by `inProcessTransport`: v1/v2 `AgentApp` or `AgentProtocolRouter`. */
export interface InProcessAgentConnector {
  connect(stream: Stream): { close?(): void; readonly closed: Promise<void> }
}

/** Connects an SDK `AgentApp` or `AgentProtocolRouter` through an in-memory stream pair, for tests and development. */
export function inProcessTransport(
  app: AgentApp | InProcessAgentConnector,
): AcpTransport & MessageTransport {
  const toAgent = new TransformStream<AnyMessage, AnyMessage>()
  const toClient = new TransformStream<AnyMessage, AnyMessage>()
  const agentConnection = app.connect({ readable: toAgent.readable, writable: toClient.writable })
  return {
    kind: 'messages',
    stream: { readable: toClient.readable, writable: toAgent.writable },
    close: () => {
      if (typeof agentConnection.close === 'function') {
        agentConnection.close()
      } else {
        void toAgent.writable.close().catch(() => {})
      }
    },
  }
}

/** The words for what the session router reports with a `data.reason`; the agent's own otherwise. */
function routerText(error: RequestError): string {
  const data = error.data as { reason?: unknown; folder?: unknown } | null
  if (data?.reason === 'folder_missing') {
    return t('agent.sessionFolderMissing', { folder: String(data.folder ?? '(none)') })
  }
  if (data?.reason === 'no_session_flag') return t('agent.noSessionFlag')
  return formatRpcErrorMessage(error)
}

const GLM_MISSING_KEY = /no api key found.*Z_AI_API_KEY/i

/** Extracts `glm-acp-agent`'s missing-key message when it surfaces as an uncoded JSON-RPC error. */
function glmMissingKeyText(error: RequestError): string | null {
  const details = (error.data as { details?: unknown } | null)?.details
  if (typeof details === 'string' && GLM_MISSING_KEY.test(details)) return details
  if (GLM_MISSING_KEY.test(error.message)) return error.message
  return null
}

/** Extracts an Antigravity OAuth refresh-token rejection message from a JSON-RPC error. */
function agyRefreshFailureText(error: RequestError): string | null {
  const details = (error.data as { details?: unknown } | null)?.details
  if (typeof details === 'string' && isAgyTokenRefreshFailure(details)) return details
  const routed = routerText(error)
  if (isAgyTokenRefreshFailure(routed)) return routed
  if (isAgyTokenRefreshFailure(error.message)) return error.message
  return null
}

/** Extracts an Antigravity transient network error from a JSON-RPC error, excluding explicit auth rejections. */
function agyTransientNetworkText(error: RequestError): string | null {
  const details = (error.data as { details?: unknown } | null)?.details
  const formatted = formatRpcErrorMessage(error)
  const routed = routerText(error)
  const candidates = [
    ...(typeof details === 'string' ? [details] : []),
    formatted,
    routed,
    error.message,
  ]
  if (candidates.some((text) => isAgyExplicitAuthRejection(text))) return null
  for (const text of candidates) {
    if (isAgyTransientNetworkError(text)) return text
  }
  return null
}

/** `session-router` 在会话打开/恢复/分支响应 `_meta` 中回传的当前会话专属子进程身份键。 */
const SESSION_PROCESS_META = 'sh.kettu/session-process'
/** `session-router` 复用已存在活跃会话子进程创建临时 guest 会话的内部元信息键。 */
const REUSE_CHILD_META = 'sh.kettu/reuse-child'
/** Timeout for in-process `agy acp` `/usage` quota reads. */
const AGY_ACP_USAGE_TIMEOUT_MS = 15_000
/** Short quiet window after receiving a complete `### Quota` reply before cancelling a hung `session/prompt` (agy 1.6.0+). */
const AGY_ACP_USAGE_SETTLE_MS = 400
/** Default interval (ms) for reconciling running agy background commands against process/transcript state. */
const DEFAULT_AGY_COMMAND_RECONCILE_MS = 5_000

/** Whether a user prompt is a standalone `/usage` slash command for `agy acp`. */
function isAgyUsagePrompt(prompt: readonly PromptBlock[]): boolean {
  if (prompt.length !== 1 || prompt[0]?.type !== 'text') return false
  return /^\/usage(?:\s|$)/i.test(prompt[0].text.trim())
}

/** 从 ACP 响应 `_meta` 中安全读取当前会话子进程的 `{ pid, startedAt }`。 */
function readSessionProcessMeta(meta: unknown): ProcessId | null {
  if (typeof meta !== 'object' || meta === null) return null
  const raw = (meta as Record<string, unknown>)[SESSION_PROCESS_META]
  if (typeof raw !== 'object' || raw === null) return null
  const { pid, startedAt } = raw as { pid?: unknown; startedAt?: unknown }
  if (
    typeof pid !== 'number' ||
    !Number.isInteger(pid) ||
    pid <= 1 ||
    typeof startedAt !== 'number' ||
    !Number.isFinite(startedAt) ||
    startedAt <= 0
  ) {
    return null
  }
  return { pid, startedAt }
}

/** The ACP messages over what the launcher gave the driver. */
function acpTransport(transport: AcpTransport | AgentTransport): AcpTransport {
  if ('kind' in transport && transport.kind === 'stdio') {
    return processTransport(transport.stdin, transport.stdout)
  }
  return { stream: transport.stream as Stream, close: () => transport.close() }
}

/** What ACP needs to know of the agent behind it, besides the neutral hooks. */
export interface AcpOptions {
  /** The catalog's agent, whose adapter's `_meta` and hidden-session removal apply. */
  agentId?: AgentId
  /** Its name, for an error about it. */
  name?: string
  /** Accounts its vendor moved to another harness, whose refusal is no sign-in to ask for. */
  movedAccounts?: MovedAccounts
  /** Its commands that stack at the start of a message, as its definition lists them. */
  stackableCommands?: readonly string[]
  /** Where agy's sub-agents are read from, its own conversation store unless given. */
  agyStore?: AgyStore
  /** Explicit `--gemini-dir` of a provider-isolated agy process, so live summary reads follow its mirror. */
  agyGeminiDir?: string
  /** 启动该代理的可执行命令与参数，用于执行 agy 的只读查询子命令（如 /skills）。 */
  spec?: LaunchSpec
  /** 启动该代理时的环境变量。 */
  env?: Env
  /** 宿主操作系统平台。 */
  platform?: Platform
  /** 启动该代理主进程时的 PID 与启动时间，用于定位后台子进程。 */
  process?: ProcessId
  /** 可选进程控制注入，便于单元测试模拟进程树终止。 */
  processControl?: ProcessControl
  /**
   * An added agy agent's own folder, given to its process with `--gemini-dir`: agy's files are
   * read under it, and its print mode runs with it as the home folder.
   */
  home?: string
  /** An administrator's agy settings file elsewhere than its usual place, injectable for tests. */
  agyAdminSettings?: string
  /** 读取 agy transcript 单步用量的函数，便于单元测试注入。 */
  agyStepReader?: AgyStepReader
  /** The agent's own record of its model requests, for one that reports only a turn's total. */
  requestLog?: RequestLog
  /** agy 上下文定义估算器，便于单元测试注入。 */
  agyContext?: AgyContextEstimator
  /** Optional agy transcript tail reader for background-wait detection, injectable for tests. */
  agyTailReader?: AgyTailReader | null
  /** Optional settle delay (ms) for agy background-wait detection, injectable for tests. */
  agyWaitSettleMs?: number
  /** Optional settle delay (ms) for OMP background-wait detection, injectable for tests. */
  ompWaitSettleMs?: number
  /** Optional fallback quiet delay (ms) for agy background-wait detection, injectable for tests. */
  agyWaitFallbackMs?: number
  /** Optional transcript-flush retry delays (ms) for agy background-wait detection, injectable for tests. */
  agyWaitRetryDelaysMs?: readonly number[]
  /** Optional backoff delays (ms) for transient agy HTTP 404 retries, injectable for tests. */
  agyNotFoundRetryDelaysMs?: readonly number[]
  /** Optional total transient agy HTTP 404 retry cap per turn, injectable for tests. */
  agyNotFoundMaxRetriesPerTurn?: number
  /** Optional resolver for which agy `app_data_dir` owns a session, injectable for tests. */
  agyAppDataDir?: (sessionId: string) => Promise<string | null>
  /** 可注入的 agy 隐藏会话清理器，便于单元测试验证清理流程。 */
  agyCleaner?: AgySessionCleaner | null
  /** 可选的 agy Swarm 磁盘监听防抖毫秒数，便于单元测试注入。 */
  agySwarmDebounceMs?: number
  /** 可选的 agy Swarm 磁盘轮询兜底毫秒数，便于单元测试注入。 */
  agySwarmPollMs?: number
  /** Optional poll interval (ms) for reconciling exited agy background commands; 0 disables. */
  agyCommandReconcileMs?: number
  /** Optional poll interval (ms) for watching agy acp-server logs for model stream retries; 0 disables. */
  agyStreamRetryPollMs?: number
  /** ACP protocol selection for dual-stack negotiation: auto-negotiate (default), v1, or v2. */
  protocol?: 'auto' | 1 | 2
  /** Bounded stderr tracker for the child process, used for harness-specific startup diagnostics. */
  stderr?: AcpStderrTracker
  /** Optional settle delay (ms) waiting for in-flight stderr on crow-cli `session/new` errors. */
  crowMcpStderrSettleMs?: number
}

export type AcpHooks = ConnectionHooks & AcpOptions

const AUTH_REQUIRED = -32000

const CLIENT_CAPABILITIES = {
  fs: { readTextFile: false, writeTextFile: false },
  terminal: false,
  auth: { terminal: true },
  session: { notices: {}, compaction: {}, configOptions: { boolean: {} } },
  subagents: {},
  // Only pages a sign-in hands over: Kettu opens them on the client that asked for the sign-in.
  elicitation: { url: {} },
  // Kilo publishes its terminal sign-in command only to a client that advertises this, and Mistral
  // Vibe its sign-in whose page the client opens.
  _meta: { 'terminal-auth': true, [DELEGATED_SIGN_IN]: true },
}

/** goose reports each model call's usage only to a client that takes its own notifications. */
const GOOSE_CLIENT_CAPABILITIES = {
  ...CLIENT_CAPABILITIES,
  _meta: { ...CLIENT_CAPABILITIES._meta, goose: { customNotifications: true } },
}

/** Cursor 仅在客户端声明 `parameterizedModelPicker` 时下发独立思考强度与上下文/快速模式选项。 */
const CURSOR_CLIENT_CAPABILITIES = {
  ...CLIENT_CAPABILITIES,
  _meta: {
    ...CLIENT_CAPABILITIES._meta,
    [CURSOR_PARAMETERIZED_MODEL_PICKER_META]: true,
  },
}

const CODEBUDDY_CLIENT_CAPABILITIES = {
  ...CLIENT_CAPABILITIES,
  _meta: { ...CLIENT_CAPABILITIES._meta, ...CODEBUDDY_CLIENT_META },
}

/** Client capabilities advertised during an ACP v1 `initialize` handshake for `agentId`. */
export function v1ClientCapabilities(agentId?: AgentId): Record<string, unknown> {
  const harness = agentId ? harnessOf(agentId) : undefined
  if (harness === 'antigravity') return { ...CLIENT_CAPABILITIES, elicitation: AGY_ELICITATION }
  if (harness === 'omp') return { ...CLIENT_CAPABILITIES, elicitation: OMP_ELICITATION }
  if (harness === 'droid') return { ...CLIENT_CAPABILITIES, elicitation: DROID_ELICITATION }
  if (harness === 'goose') return GOOSE_CLIENT_CAPABILITIES
  if (harness === 'cursor') return CURSOR_CLIENT_CAPABILITIES
  if (harness === 'codebuddy') return CODEBUDDY_CLIENT_CAPABILITIES
  return CLIENT_CAPABILITIES
}

type AuthMethodMeta = {
  type?: unknown
  args?: unknown
  env?: unknown
  vars?: unknown
  'env-var'?: unknown
  'terminal-auth'?: { command?: unknown; args?: unknown } | null
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

function stringMap(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null) return {}
  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  )
}

/** `_meta["terminal-auth"]`'s command, which runs as given rather than after the launch command. */
function namedCommand(meta: AuthMethodMeta | null | undefined): {
  command: string
  args: string[]
} | null {
  const named = meta?.['terminal-auth']
  if (typeof named !== 'object' || named === null) return null
  if (typeof named.command !== 'string' || named.command === '') return null
  return { command: named.command, args: stringList(named.args) }
}

// Agents that take HTTP MCP servers in `session/new` without declaring `mcpCapabilities`, from
// the version checked: agy 1.5.9 discovers, initializes and lists tools with the given headers.
const UNDECLARED_HTTP: Partial<Record<AgentId, string>> = {
  antigravity: '1.5.9',
}

function takesHttpUndeclared(agentId: AgentId | undefined, init: InitializeResponse): boolean {
  const since = agentId ? UNDECLARED_HTTP[agentId] : undefined
  const version = init.agentInfo?.version
  return since !== undefined && typeof version === 'string' && compareVersions(version, since) >= 0
}

/** Extracts env-var declarations from ACP `vars` arrays or legacy `env` string maps. */
function authEnvVars(
  method: AuthMethod,
  meta: AuthMethodMeta | null | undefined,
): { name: string; optional: boolean }[] {
  const seen = new Set<string>()
  const result: { name: string; optional: boolean }[] = []
  const rawVars = (method as { vars?: unknown }).vars ?? meta?.vars
  if (Array.isArray(rawVars)) {
    for (const item of rawVars) {
      if (typeof item !== 'object' || item === null) continue
      const { name, optional } = item as { name?: unknown; optional?: unknown }
      if (typeof name !== 'string' || name === '' || seen.has(name)) continue
      seen.add(name)
      result.push({ name, optional: optional === true })
    }
  }
  for (const [name, value] of Object.entries(
    stringMap(meta?.env ?? (method as { env?: unknown }).env),
  )) {
    if (name === '' || seen.has(name)) continue
    seen.add(name)
    result.push({ name, optional: value === 'optional' })
  }
  return result
}

/** One of `init.authMethods`, reading the metadata forms agents publish a terminal sign-in in. */
function authMethod(method: AuthMethod): AuthMethodInfo {
  const meta = method._meta as AuthMethodMeta | null | undefined
  const named = namedCommand(meta)
  const declaredType = (method as AuthMethod & { type?: unknown }).type
  const declared = declaredType === 'terminal'
  const envDeclared =
    declaredType === 'env_var' || meta?.type === 'env_var' || meta?.type === 'env-var'
  const terminal = declared || named !== null || meta?.type === 'terminal'
  const declaredArgs = (method as { args?: string[] }).args ?? []
  const args = named?.args ?? (declared ? declaredArgs : stringList(meta?.args))
  const env = declared
    ? { ...((method as { env?: Record<string, string> }).env ?? {}) }
    : stringMap(meta?.env)
  return {
    id: method.id,
    name: method.name,
    ...(method.description ? { description: method.description } : {}),
    type: terminal ? 'terminal' : envDeclared ? 'env' : 'agent',
    ...(named ? { command: named.command } : {}),
    args: terminal ? args : [],
    env: terminal ? env : {},
    ...(envDeclared ? { envVars: authEnvVars(method, meta) } : {}),
  }
}

// Updates for a session id nobody registered yet, such as the commands an agent sends right
// after answering `session/new`, wait here for the session to register.
const PENDING_SESSIONS = 32
const PENDING_UPDATES = 2_000
const PENDING_TTL_MS = 60_000
/** Cooldown before retrying self-heal when `prepareSubagent` did not re-attach a child. */
const SUBAGENT_HEAL_RETRY_MS = 2_000
// OpenCode marks a subagent's updates, which it sends on the session the subagent runs under.
const CHILD_SESSION_META = 'opencode/child-session'
const CHILD_SESSIONS = 1_000
// Sessions Kettu closed: their late updates are dropped, not kept for a later register.
const CLOSED_SESSIONS = 256

/** agy's plan files in a session: the calls of this turn that write one, and what they wrote. */
interface AgyPlans {
  calls: Map<string, string>
  written: { toolCallId: string; file: string } | null
  /** The plan an earlier turn wrote, which a rewrite need not mark for review again. */
  last: string | null
}

/** 单个会话取消链路的关键时间点（单调时钟毫秒），用于定位取消卡顿阶段。 */
interface AcpCancelTrace {
  startedAt: number
  notifiedAt: number | null
  responseAt: number | null
}

/** Per-prompt cancellation guard covering all async preparation before `session/prompt` is dispatched. */
interface PendingPrompt {
  cancelled: boolean
  settled: boolean
  waitingConfig: boolean
  cancelledWhileWaitingConfig: boolean
  cancelTrace: AcpCancelTrace | null
  done: Promise<void>
  cancel(trace?: AcpCancelTrace | null): void
  reject(error: unknown): void
}

function elapsedMs(start: number, end: number): number {
  return Math.max(0, Math.round(end - start))
}

/** agy 会话的访问模式与重启状态（同时承载完全访问重启与 Kettu 托管 Auto 模式）。 */
interface AgyAccess {
  cwd: string
  options: SessionOptions
  /** 底层进程是否以 `--dangerously-skip-permissions` 启动。 */
  full: boolean
  /** 当前是否处于 Kettu 托管的 Auto 模式（底层 agy 保持 default，审批统一经 Kettu 风险引擎）。 */
  managedAuto: boolean
  /** 底层 agy 进程当前实际的 mode 值（未覆盖前）。 */
  rawMode: string | null
  /** 展示给界面的最新配置列表（含补齐的 auto 与完全访问选项）。 */
  config: ConfigOption[]
  /** 等待当前回合或后台任务结束后切换到的目标模式。 */
  pending: string | null
  /** 正在重启 agy 进程切换到的目标模式。 */
  switching: string | null
  /** The restart under way, which the session's next requests wait for. */
  restarting: Promise<void> | null
}

/** Grok 会话的托管权限模式状态（按 sessionId 隔离）。 */
interface GrokAccess {
  /** 当前生效的托管权限模式。 */
  mode: GrokMode
  /** 进入 Plan 模式前所处的权限模式，供模型主动退出 Plan 模式时还原。 */
  beforePlan: GrokMode
  /** 正在经 `session/set_mode` 进出 Plan 模式时的目标模式，屏蔽中间态通知抖动。 */
  switchingTo: GrokMode | null
  /** 上游是否已原生提供包含完全访问的 mode 选项（为 true 时直接透传上游）。 */
  nativeMode: boolean
  /** 展示给界面的最新配置列表。 */
  config: ConfigOption[]
}

/** Per-session Kettu-managed permission and plan state for OMP (`omp acp`). */
interface OmpAccess {
  mode: OmpMode
  beforePlan: OmpBuildMode
  switchingTo: OmpMode | null
  nativeMode: boolean
  supportsPlan: boolean
  enforced: boolean
  cwd: string | null
  grants: OmpSessionGrants
  lastPlanMarkdown: string | null
  config: ConfigOption[]
}

/** A plan agy wrote in a turn, as the entry that shows it. */
interface AgyPlan {
  entryId: string
  toolCallId: string
  file: string
  markdown: string
  options: PermissionOption[]
}

/** Per-session streaming strippers and turn tracking for Antigravity replies. */
interface AgySuggestionState {
  systemMessageStripper: AgySystemMessageStripper
  stripper: AgySuggestionStripper
  messageId: string | null
  pendingMarker: MarkerOutcome | null
  hadReplyText: boolean
  isCompact: boolean
}

/**
 * Updates that end or interrupt a contiguous agent text message block.
 * `agent_thought_chunk` is intentionally excluded because `agy` can interleave late thought tail
 * chunks with early reply chunks within the same model step without ending the reply.
 */
const AGENT_MESSAGE_BOUNDARIES: ReadonlySet<SessionUpdate['sessionUpdate']> = new Set([
  'agent_message_chunk',
  'user_message_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
  'plan_update',
  'plan_removed',
  'notice',
  'compaction_update',
  'compaction_summary_chunk',
  'session_message',
  'session_message_chunk',
])

/** Updates showing agy resumed real work after an inline transient warning. */
const AGY_PROGRESS_UPDATES: ReadonlySet<SessionUpdate['sessionUpdate']> = new Set([
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
  'plan_update',
])

/** Kettu's prompt blocks as ACP content blocks. */
function contentBlocks(prompt: readonly PromptBlock[], agy = false): ContentBlock[] {
  return prompt.map((block): ContentBlock => {
    switch (block.type) {
      case 'text':
        return { type: 'text', text: block.text }
      case 'image':
        return {
          type: 'image',
          mimeType: block.mimeType,
          data: block.data,
          ...(block.uri !== undefined ? { uri: block.uri } : {}),
        }
      case 'audio':
        return {
          type: 'audio',
          mimeType: block.mimeType,
          data: block.data,
        }
      case 'resource_link':
        return {
          type: 'resource_link',
          uri: block.uri,
          name: block.name,
          ...(block.mimeType !== undefined ? { mimeType: block.mimeType } : {}),
          ...(block.size !== undefined ? { size: block.size } : {}),
        }
      case 'resource':
        if ('text' in block.resource) {
          return {
            type: 'resource',
            resource: {
              uri: block.resource.uri,
              mimeType: block.resource.mimeType,
              text: block.resource.text,
            },
          }
        }
        // Downgrade binary blob resources (e.g. PDF/video) to resource links for agy so
        // OpenAI-wire-protocol models do not reject inline data and poison the session history.
        if (agy && block.resource.uri !== '') {
          return {
            type: 'resource_link',
            uri: block.resource.uri,
            name: fileBaseName(block.resource.uri),
            ...(block.resource.mimeType ? { mimeType: block.resource.mimeType } : {}),
            size: base64Size(block.resource.blob),
          }
        }
        return {
          type: 'resource',
          resource: {
            uri: block.resource.uri,
            mimeType: block.resource.mimeType,
            blob: block.resource.blob,
          },
        }
    }
  })
}

/** Kettu's MCP servers as ACP's. */
export function mcpServers(servers: readonly McpServer[] | undefined): AcpMcpServer[] {
  return (servers ?? []).map((server): AcpMcpServer => {
    if (server.type === 'stdio') {
      return {
        name: server.name,
        command: server.command,
        args: [...server.args],
        env: server.env.map(({ name, value }) => ({ name, value })),
      }
    }
    return {
      type: server.type,
      name: server.name,
      url: server.url,
      headers: server.headers.map(({ name, value }) => ({ name, value })),
    }
  })
}

interface HiddenCollector {
  onUpdate: (update: SessionUpdate) => void
  hadDenial: boolean
  deniedTools: Set<string>
  cancelled: boolean
}

export class AcpConnection implements AgentConnection {
  private readonly connection: ClientConnection
  private readonly targets = new Map<string, SessionTarget>()
  private readonly pending = new Map<string, { at: number; updates: SessionUpdate[] }>()
  private readonly unregistered = new Set<string>()
  /** Sessions Kettu runs a report in, which no thread shows. */
  private readonly collectors = new Map<string, HiddenCollector>()
  /** 隐藏会话（侧聊/摘要等）打开或 fork 时的工作目录，用于只读权限敏感路径判定。 */
  private readonly hiddenCwds = new Map<string, string>()
  /** OpenCode's subagent sessions, to the session each runs under. */
  private readonly children = new Map<string, string>()
  /** How its hidden sessions go, once `initialize` has answered. */
  private removal: Removal | null = null
  /** Hidden sessions an agent keeps once prompted: open to read, never to prompt. */
  private readonly unprompted = new Set<string>()
  /** agy 会话各权限模式下自动放行的 MCP 工具集合。 */
  private readonly autoAllowed = new Map<string, AgyAutoAllow>()
  /** The version the agent named in `initialize`. */
  private version: string | null = null
  /** How the agent names the MCP tools it calls, once `initialize` has answered. */
  private naming: McpNaming | null = null
  /** True when the running process identified itself as the dev/test fake agent. */
  private fakeAgentProcess = false
  /** The sign-in in progress, which the next `authenticate` written out runs for. */
  private signIn: SignInClient | null = null
  /** The sign-in each `authenticate` in flight runs for, by its JSON-RPC id as a string. */
  private readonly signInRequests = new Map<string, SignInClient>()
  private readonly openAsks = new OpenAsks()
  /** Active prompt token per session, so a late exit of a closed session's prompt never clears or blocks a reopened session. */
  private readonly prompting = new Map<string, symbol>()
  /** The tokens of the model calls of each prompt in flight, as its message chunks carried them. */
  private readonly chunkUsage = new Map<string, TokenTotals>()
  /** goose's model calls of each prompt in flight, from its own notifications, by message id. */
  private readonly gooseCalls = new Map<string, { tokens: TokenTotals | null; ids: Set<string> }>()
  /** agy's plan files, by session. */
  private readonly agyPlans = new Map<string, AgyPlans>()
  private readonly agyPlanTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** The mode each agy session was in before it entered Plan mode, which a plan builds in. */
  private readonly agyBuildModes = new Map<string, string>()
  /** agy offers full access, once `initialize` has answered. */
  private fullAccess = false
  /** CodeBuddy's session router advertised `--no-session-persistence` for hidden option probes. */
  private codebuddyNoPersist = false
  /** Session removal capabilities captured at `initialize`, reused on deferred router updates. */
  private initCapabilities: Pick<
    AgentInit['capabilities'],
    'closeSession' | 'deleteSession'
  > | null = null
  /** Latest authoritative `_kettu/router_capabilities` payload from the session router, if any. */
  private routerCapabilitiesMeta: Record<string, unknown> | null = null

  /** Exposed only for Antigravity connections, where full access depends on the router flag. */
  readonly offersFullAccess?: () => boolean
  /** Exposed for Antigravity connections to query refreshed plan limits in-process via ACP `/usage`. */
  readonly readLiveLimits?: (existingLimits?: readonly PlanLimit[]) => Promise<PlanLimit[] | null>
  /** Whether `agy acp` supports the non-model `/usage` command (1.5.31+ or advertised in commands). */
  private agyAcpUsageSupported = false
  /** Reusable hidden guest session for in-process `agy acp` `/usage` quota reads. */
  private agyUsageGuest: { sessionId: string; pid: number | null } | null = null
  private agyUsageAwaitingChild = false
  /** In-flight deduplication promise for `readAgyLiveLimits`. */
  private agyUsageRead: Promise<PlanLimit[] | null> | null = null
  /** Captures agent reply text when the user sends `/usage` in an active agy session. */
  private readonly agyPromptUsageCapture = new Map<string, string[]>()
  /** The session router accepts per-session `--app-data-dir` routing, once `initialize` answered. */
  private agyAppDataDirRouting = false
  /** Resolved `app_data_dir` for loaded/resumed agy sessions (e.g. `'antigravity'` for IDE). */
  private readonly agyAppDataDirs = new Map<string, string>()
  /** Non-default `app_data_dir` observed during multi-store `session/list`, bounded LRU fallback. */
  private readonly agyListedAppDataDirs = new Map<string, string>()
  /** agy 打开的隐藏会话集合，用于识别发过 prompt 后需要静默清理的会话。 */
  private readonly agyHidden = new Set<string>()
  /** 已落盘（发过 prompt 或由隐藏 fork 创建）、关闭后必须执行清理的 agy 隐藏会话集合。 */
  private readonly agyDirtyHidden = new Set<string>()
  /** agy 隐藏会话的外部静默清理器（基于 `agy conversations clean --yes`）。 */
  private readonly agyCleaner: AgySessionCleaner | null = null
  /** agy takes a system prompt addition for a new session, once `initialize` has answered. */
  private appendsSystemPrompt = false
  /** Agent advertises `sessionCapabilities.additionalDirectories`, once `initialize` has answered. */
  private supportsAdditionalDirectories = false
  /** agy 会话的托管模式与完全访问状态（按 sessionId 索引）。 */
  private readonly agyAccess = new Map<string, AgyAccess>()
  /** 按会话缓存 Antigravity 最新已知配置（含隐藏会话），供模型前置校验与回退使用。 */
  private readonly agySessionConfigs = new Map<string, ConfigOption[]>()
  /** Antigravity sessions whose backing `agy acp` subprocess reported an empty/poisoned model table. */
  private readonly agyPoisonedSessions = new Set<string>()
  /** Grok 会话的托管权限模式状态（按 sessionId 索引）。 */
  private readonly grokAccess = new Map<string, GrokAccess>()
  /** Per-session Kettu-managed permission state for OMP sessions. */
  private readonly ompAccess = new Map<string, OmpAccess>()
  /** Monotonic counter for synthetic tool call IDs on OMP form elicitations. */
  private ompElicitationSeq = 0
  /** Monotonic counter for synthetic tool call IDs on Factory Droid form elicitations. */
  private droidElicitationSeq = 0
  /** Cursor 被规范化为布尔开关的字符串下拉选项编码表，供 `setConfigOption` 还原线上字符串值。 */
  private readonly cursorBooleanSelects = new Map<string, CursorBooleanSelectEncoding>()
  /** The effort options of Devin's models, by model id, as its sessions showed them. */
  private readonly devinEfforts = new Map<string, ConfigOption>()
  /** Sessions whose model selector came from legacy ACP `models` (`SessionModelState`) or Hermes config fallback. */
  private readonly legacyModelSessions = new Set<string>()
  /** Latest known config snapshot for Hermes and legacy-model sessions, used after `session/set_model`. */
  private readonly sessionModelConfigs = new Map<string, ConfigOption[]>()
  /** Latest Hermes `config.yaml` model option read for this connection. */
  private hermesConfigOption: ConfigOption | null = null
  private hermesProviderKeys: ReadonlyMap<string, string> | undefined
  /** Per-session serialization tail for config mutations and agy access restarts. */
  private readonly configQueues = new Map<string, Promise<void>>()
  /** 正在执行 `session/prompt` 前置准备（配置等待、模型校验、指标基线预热）的待发送回合守卫集合（按 sessionId 索引）。 */
  private readonly pendingPrompts = new Map<string, Set<PendingPrompt>>()
  /** 当前会话进行中的取消耗时追踪记录（按 sessionId 索引），供退出 prompt 时输出结构化日志。 */
  private readonly cancelTraces = new Map<string, AcpCancelTrace>()
  /** agy 根会话（及其子智能体共享）的「本会话总是允许」授权记忆。 */
  private readonly agySessionGrants = new Map<string, AgySessionGrants>()
  /** agy 用户 settings.json 中 permissions.ask 规则缓存（按文件 mtime 自动刷新）。 */
  private readonly agyUserAskRules = new AgyUserAskRules()
  private readonly agyAskPolicies: AgyAskPolicies
  /** The prompts of each agy turn running, for an agy that takes a message into one. */
  private readonly chains = new Map<string, PromptChain>()
  /** agy's commands, by session: the turn's, and those that outlived theirs. */
  private readonly agyCommands = new Map<string, AgyCommands>()
  /** 各会话专属底层子进程身份（由 session-router 注入），用于精准限定进程树停止边界。 */
  private readonly sessionProcesses = new Map<string, ProcessId>()
  /** 已执行过一次性 OS 进程绑定探测的 agy 后台命令 toolCallId（按 sessionId 分组防重复）。 */
  private readonly agyBoundProbed = new Map<string, Set<string>>()
  /** Periodic liveness reconciler timers per agy session while background commands are running. */
  private readonly agyCommandReconcilers = new Map<string, ReturnType<typeof setInterval>>()
  /** Single-flight guard preventing overlapping background-command reconciliations per session. */
  private readonly agyReconciling = new Set<string>()
  /** agy's sub-agents, once `initialize` named a version they were measured on. */
  private subagents: AgySubagents | null = null
  /** Antigravity Swarm 只读监听与无盘降级引擎。 */
  private agySwarm: AgySwarm | null = null
  /** 已通过 `loadSubagent` 挂入父 agy 进程的子代理会话 ID 集合。 */
  private readonly loadedSubagents = new Set<string>()
  /** Unloaded agy subagents currently undergoing self-heal re-attachment from live updates. */
  private readonly healingSubagents = new Set<string>()
  /** Backoff timestamps avoiding tight retry loops when self-heal cannot re-attach a child. */
  private readonly healRetryAfter = new Map<string, number>()
  /** The names of the MCP servers each agy session was opened with. */
  private readonly agyMcpServers = new Map<string, readonly string[]>()
  /** Servers seen in agy's own configuration, kept once seen since a running agy keeps them. */
  private readonly agyConfigServers = new Set<string>()
  kettuMcpDisabled = false
  /** Where each agy session was opened and with which servers, which its sub-agents load with. */
  private readonly agyOpened = new Map<string, { cwd: string; options: SessionOptions }>()
  /** Working directory recorded before session/load or session/resume so mid-resume commands tag immediately. */
  private readonly agySkillCwds = new Map<string, string>()
  /** Skill names discovered on disk for each agy working directory, to tag skills as stackable. */
  private readonly agySkillNames = new Map<
    string,
    { names: ReadonlySet<string>; scannedAt: number }
  >()
  /** In-flight disk skill scans per agy working directory, to avoid duplicate concurrent scans. */
  private readonly agySkillScans = new Map<string, Promise<ReadonlySet<string> | undefined>>()
  /** Latest raw commands received per agy session, re-mapped once disk skill scan finishes. */
  private readonly agyRawCommands = new Map<
    string,
    { commands: readonly AvailableCommand[]; skills: ReadonlySet<string> | undefined }
  >()
  /** The session each of agy's sub-agents was loaded under. */
  private readonly subagentParents = new Map<string, string>()
  /** Sub-agents opened again whose replay Kettu already shows. */
  private readonly muted = new Set<string>()
  /** Per-step timing and transcript metrics reader for Antigravity (agy) sessions. */
  private readonly agyMetrics: AgyMetrics | null = null
  /** Generic stream timing and token metrics tracker for all non-agy ACP harnesses. */
  private readonly acpMetrics: AcpMetrics | null = null
  /** Detects when agy finished replying and is idle waiting on background work. */
  private agyWait: AgyBackgroundWait | null = null
  /** Watches active agy prompts' acp-server logs for upstream stream timeout/retry events. */
  private agyStreamRetry: AgyStreamRetryWatcher | null = null
  /** Detects when OMP finished replying and is held open waiting on async background jobs. */
  private ompWait: OmpBackgroundWait | null = null
  private kimiGoal: KimiGoalTracker | null = null
  /** Per-session streaming strippers for agy's hidden `<!--kettu-next: ...-->` marker. */
  private readonly agySuggestions = new Map<string, AgySuggestionState>()
  /** Trailing inline warning notice observed during the current agy prompt (`id` is null while suppressed for auto-retry). */
  private readonly agyTurnNotice = new Map<string, { id: string | null; message: string }>()
  /** agy sessions whose current prompt or steered segment is a `/compact` awaiting completion. */
  private readonly agyPendingCompact = new AgyRunningCompacts(this.targets)
  /** Replayed `/compact` tracking during `session/load` for Antigravity. */
  private readonly agyReplayCompaction = new AgyReplayCompactionState()
  /** Active per-turn transient 404 retry budget and backoff timer for each agy session. */
  private readonly agyNotFoundRetry = new Map<string, AgyNotFoundRetryState>()
  /** Tracks clean-resume restart notice suppression and pending MCP re-attach after server restarts. */
  private readonly agyRestart = new AgyRestartState()
  /** Whether a crow-cli session-open RPC has already been attempted on this connection. */
  private hasAttemptedCrowSession = false
  /** Per-session stabilized window state for agy (avoids ACP 1M vs disk 512K ping-pong). */
  private readonly agyWindows = new Map<
    string,
    {
      model: string | null
      acpSize: number | null
      effectiveSize: number | null
      minGenIdx: number | null
      knownMaxGenIdx: number | null
      modelSwitchSeq: number
      maxGenPromise: Promise<void> | null
    }
  >()
  /** CodeBuddy 2.188+ 通过 `usage_update._meta['codebuddy.ai/usageByCategory']` 推送的最新上下文明细缓存。 */
  private readonly codebuddyContext = new Map<string, ContextBreakdown>()
  /**
   * CodeBuddy sessions whose reported initial model has not yet been sent back explicitly.
   * CodeBuddy CLI reports a resolved `currentModelId` on `session/new`, `load`, `resume`, and
   * `fork` while leaving its runtime `requestOptions.model` and `options.model` empty until the
   * client explicitly sets the model; without an explicit sync, prompts fall back to the CLI's
   * default free model.
   */
  private readonly codebuddyUnsyncedModels = new Map<string, CodebuddyInitialModel>()
  /** CodeBuddy sessions whose runtime model has already been explicitly synced in this attachment. */
  private readonly codebuddySyncedModels = new Set<string>()
  /** 仅在 Antigravity 连接上挂载：从本地轨迹库只读获取官方精确上下文分类构成。 */
  readonly readContext?: (
    sessionId: string,
    cwd: string,
    options: SessionOptions,
  ) => Promise<ContextBreakdown | null>
  /** 仅在 Antigravity 连接上挂载：估算当前会话可加载的 Skills 与 MCP 工具定义大小。 */
  readonly readContextEstimates?: (sessionId: string, cwd: string) => Promise<ContextEstimates>
  /** 仅在 Antigravity 连接上挂载：通过宿主进程树安全终止单个后台命令子进程。 */
  readonly stopTask?: (sessionId: string, taskId: string) => Promise<void>
  /** 仅在 Antigravity 连接上挂载：为无独立 OS 进程的定时任务生成取消指令文本。 */
  readonly cancelTaskPrompt?: (sessionId: string, taskId: string) => string | null
  /** 仅在 Antigravity 连接上挂载：读取后台命令实时日志的尾部 8 KiB 输出。 */
  readonly taskOutput?: (
    sessionId: string,
    taskId: string,
  ) => Promise<{ output: string; truncated: boolean }>
  /** 仅在 Antigravity 连接上挂载：按字节偏移分段读取后台命令的完整本地日志文件。 */
  readonly taskLog?: (
    sessionId: string,
    taskId: string,
    options?: { maxBytes?: number; beforeOffset?: number },
  ) => Promise<import('@shared/agent-host').TaskLogResult>
  /** Mounted only on Antigravity connections: checks whether native fork rewind is available. */
  readonly canForkRewind?: (sessionId: string, cwd: string) => Promise<boolean>
  /** Mounted only on Antigravity connections: rewinds via native per-turn `session/fork`. */
  readonly rewindSession?: (
    sessionId: string,
    cwd: string,
    point: RewindPoint,
    title: string | null,
  ) => Promise<RewoundSession>
  private canCloseSession = false
  private canResumeSession = false
  private canLoadSession = false

  private constructor(
    private readonly transport: AcpTransport,
    private readonly hooks: AcpHooks,
  ) {
    this.agyAskPolicies = new AgyAskPolicies({
      home: hooks.home,
      adminFile: hooks.agyAdminSettings,
      platform: hooks.platform,
      env: hooks.env,
      log: (message) => hooks.log('warn', message),
    })
    const app = client({ name: 'Kettu' })
      .onNotification(methods.client.session.update, (ctx) => {
        this.openAsks.ended(ctx.params.sessionId, ctx.params.update)
        this.deliver(ctx.params.sessionId, ctx.params.update)
      })
      .onRequest(methods.client.session.requestPermission, async (ctx) => {
        const target = this.targets.get(ctx.params.sessionId)
        if (!target) {
          // 隐藏收集会话（侧聊 fork/hidden、后台标题/摘要等）不在 targets 中，按只读策略静默裁决：
          // 安全只读工具放行，写/执行/危险/未知工具返回 reject_once 而非 cancelled，避免整轮中止。
          const collector = this.collectors.get(ctx.params.sessionId)
          if (collector) {
            const asked = this.agy ? unwrapAgyMcpTool(ctx.params.toolCall) : ctx.params.toolCall
            const userAskRules = this.agy
              ? await this.agyUserAskRules.read(this.hooks.home)
              : undefined
            const resolved = resolveHiddenPermission(asked, ctx.params.options, {
              cwd: this.hiddenCwds.get(ctx.params.sessionId) ?? null,
              agy: this.agy,
              platform: this.hooks.platform,
              homeDir: this.hooks.home,
              userAskRules,
            })
            if (resolved.decision !== 'allow_once') {
              collector.hadDenial = true
              const deniedName = describeHiddenDeniedTool(asked)
              if (deniedName) collector.deniedTools.add(deniedName)
            }
            if (resolved.decision === 'cancelled') {
              hooks.log(
                'warn',
                `Hidden session ${ctx.params.sessionId} permission request lacked reject_once option`,
              )
            }
            return resolved.response
          }
          // Never approve without the user: a request for an unknown session is declined.
          hooks.log('warn', `Permission request for unknown session ${ctx.params.sessionId}`)
          return { outcome: { outcome: 'cancelled' } }
        }
        // 解包 agy 懒加载 MCP 包装层（call_mcp_tool）与 Kettu 网关（call_kettu_tool），还原为真实工具再做权限判定。
        const asked = this.agy
          ? unwrapAgyMcpTool(ctx.params.toolCall, target.context().scope)
          : ctx.params.toolCall
        const autoReview = this.agy ? readPermissionAutoReview(ctx.params) : null
        const hardAutoReviewEscalation = isHardAutoReviewEscalation(autoReview)
        const allowOnceId =
          ctx.params.options.find((option) => option.kind === 'allow_once')?.optionId ?? null
        let agyDecision: ReturnType<typeof evaluateAgyPermission> | null = null
        let agyGrants: AgySessionGrants | undefined
        let agyMcp: AgyMcpIdentity | null | undefined
        // What agy's settings want asked, which nothing saved in Kettu may answer.
        let agyAsks = { ask: false, rule: false }
        // The same for managed Auto, which keeps to these settings whatever agy's version.
        let autoAsks = agyAsks

        const evalPlatform = this.hooks.platform ?? (process.platform as Platform)
        const evalShell: 'posix' | 'powershell' =
          evalPlatform === 'win32'
            ? shellKindForPath(readWindowsEnv(this.hooks.env ?? {}, 'SHELL'), 'win32') === 'posix'
              ? 'posix'
              : 'powershell'
            : 'posix'

        if (this.agy) {
          await this.readAgyConfigServers()
          agyMcp = resolveAgyMcpIdentity(asked, this.agyKnownMcpServers(ctx.params.sessionId))
          const rootId = this.agyRootOf(ctx.params.sessionId)
          const access = this.agyAccess.get(rootId)
          const cwd = this.agyOpened.get(rootId)?.cwd ?? null
          // 用户已切到完全访问（含回合运行中挂起或后台重启切换中）时，自动放行工具权限请求，
          // 避免本轮或子代理结束前仍反复弹窗（仍遵守下方 PLUG-7 插件预检）。
          const fullAccess =
            access?.full === true ||
            access?.pending === FULL_ACCESS ||
            access?.switching === FULL_ACCESS
          const autoMode = !fullAccess && this.agyMode(ctx.params.sessionId) === AUTO_MODE
          agyGrants = this.agyGrantsOf(rootId)
          const userAskRules = autoMode
            ? await this.agyUserAskRules.read(this.hooks.home)
            : undefined
          const rulesWin = askRulesWin(this.version)
          if (!fullAccess && (autoMode || rulesWin)) {
            const asks = mustAsk(asked, await this.agyAskPolicies.read(), {
              cwd,
              platform: evalPlatform,
              mcp: agyMcp,
            })
            if (rulesWin) agyAsks = asks
            if (autoMode) autoAsks = asks
          }
          const evalContext = {
            cwd,
            autoMode,
            allowed: this.autoAllowed.get(ctx.params.sessionId),
            sessionGrants: agyAsks.ask ? undefined : agyGrants,
            mcp: agyMcp,
            userAskRules,
            platform: evalPlatform,
            shell: evalShell,
            agentHome: this.hooks.home,
            agyAppDataDir: this.agyAppDataDirs.get(rootId),
          }
          agyDecision = fullAccess
            ? { action: 'allow', source: 'always' }
            : evaluateAgyPermission(asked, evalContext)
          // What Auto would let through, but the settings want asked, is asked as without Auto.
          if (autoAsks.ask && agyDecision.action === 'allow' && agyDecision.source === 'auto') {
            agyDecision = evaluateAgyPermission(asked, { ...evalContext, autoMode: false })
          }
          // Never let managed Auto or a session grant silently bypass a hard upstream escalation
          // (e.g. PreToolUse force_ask_hook, secure_mode, cross_project_isolation, effective_grant).
          if (
            hardAutoReviewEscalation &&
            !fullAccess &&
            agyDecision.action === 'allow' &&
            agyDecision.source !== 'always'
          ) {
            const meta = evaluateAgyPermission(asked, {
              cwd,
              autoMode: false,
              allowed: this.autoAllowed.get(ctx.params.sessionId),
              mcp: agyMcp,
              platform: evalPlatform,
              shell: evalShell,
              agentHome: this.hooks.home,
              agyAppDataDir: this.agyAppDataDirs.get(rootId),
            })
            agyDecision = {
              action: 'ask',
              risk: meta.action === 'ask' && meta.risk === 'destructive' ? 'destructive' : 'risky',
              ...(meta.action === 'ask' && meta.reason ? { reason: meta.reason } : {}),
              sessionGrant:
                forbidsAutoReviewSessionGrant(autoReview) || meta.action !== 'ask'
                  ? null
                  : meta.sessionGrant,
            }
          } else if (hardAutoReviewEscalation && agyDecision.action === 'ask') {
            const redundantUserRule =
              autoReview?.trigger?.type === 'effective_grant' &&
              agyDecision.reason === t('antigravity.auto.reason.userRule')
            agyDecision = {
              ...agyDecision,
              risk: agyDecision.risk === 'safe' ? 'risky' : agyDecision.risk,
              ...(redundantUserRule ? { reason: undefined } : {}),
              ...(forbidsAutoReviewSessionGrant(autoReview) ? { sessionGrant: null } : {}),
            }
          }
          if ((agyAsks.ask || autoAsks.ask) && agyDecision.action === 'ask') {
            agyDecision = {
              ...agyDecision,
              ...((agyAsks.rule || autoAsks.rule) && !agyDecision.reason
                ? { reason: t('antigravity.auto.reason.userRule') }
                : {}),
              ...(agyAsks.ask ? { sessionGrant: null } : {}),
            }
          }
          if (agyDecision.action === 'allow' && allowOnceId !== null) {
            // 遵守 PLUG-7：即便命中自动放行，也必须先经过已安装插件的权限预检（插件可拒绝、不能批准）。
            const shaped = fromAgy(asked, this.agyKnownMcpServers(ctx.params.sessionId))
            const denied = await this.checkAutoAllowPlugin(
              target,
              shaped,
              ctx.params.toolCall.toolCallId,
              mapPermissionOptions(ctx.params.options),
              ctx.signal,
            )
            if (denied) return denied
            return { outcome: { outcome: 'selected', optionId: allowOnceId } }
          }
        }

        // Grok 完全访问模式兜底：主路径已通过 `_x.ai/yolo_mode_changed` 在服务端关闭确认弹窗；
        // 若旧版 Grok CLI 忽略扩展通知或出现切换竞态仍发来权限请求，遵守 PLUG-7 插件预检后自动放行。
        if (this.grok && allowOnceId !== null) {
          const access = this.grokAccess.get(ctx.params.sessionId)
          const grokFullAccess =
            access !== undefined &&
            !access.nativeMode &&
            (access.mode === GROK_FULL_ACCESS_MODE || access.switchingTo === GROK_FULL_ACCESS_MODE)
          if (grokFullAccess) {
            const denied = await this.checkAutoAllowPlugin(
              target,
              ctx.params.toolCall,
              ctx.params.toolCall.toolCallId,
              mapPermissionOptions(ctx.params.options),
              ctx.signal,
            )
            if (denied) return denied
            return { outcome: { outcome: 'selected', optionId: allowOnceId } }
          }
        }

        let ompDecision: OmpPolicyDecision | null = null
        let ompState: OmpAccess | undefined
        if (this.omp) {
          ompState = this.ompAccess.get(ctx.params.sessionId)
          if (ompState && !ompState.nativeMode) {
            ompDecision = evaluateOmpPermission(ctx.params.toolCall, {
              mode: ompState.switchingTo ?? ompState.mode,
              cwd: ompState.cwd,
              enforced: ompState.enforced,
              grants: ompState.grants,
              platform: this.hooks.platform,
              homeDir: this.hooks.home,
            })
            if (ompDecision.action === 'allow' && allowOnceId !== null) {
              // Respect PLUG-7: even auto-allowed calls run installed permission plugin preflight.
              const denied = await this.checkAutoAllowPlugin(
                target,
                ctx.params.toolCall,
                ctx.params.toolCall.toolCallId,
                ompPermissionOptions(ctx.params.options, ompDecision),
                ctx.signal,
              )
              if (denied) return denied
              return { outcome: { outcome: 'selected', optionId: allowOnceId } }
            }
          }
        }

        const knownMcpServers = this.agy ? this.agyKnownMcpServers(ctx.params.sessionId) : undefined
        const shaped = this.agy
          ? await inWholeFile(
              fromAgy(asked, knownMcpServers),
              (file) => target.readProjectFile?.(file) ?? Promise.resolve(null),
            )
          : ctx.params.toolCall
        const context = this.withPlatform(target.context())
        const toolCall = askedCall(shaped, this.naming, context)
        const { entryId, output } = mapPermissionToolCall(toolCall, context)
        const options =
          this.omp && ompDecision !== null
            ? ompPermissionOptions(ctx.params.options, ompDecision)
            : mapPermissionOptions(ctx.params.options)
        // agy ACP 仅提供 allow_once / reject_once；对非高危拦截补齐「本会话总是允许」选项。
        if (
          this.agy &&
          agyDecision?.action === 'ask' &&
          agyDecision.sessionGrant &&
          allowOnceId !== null &&
          !options.some((option) => option.kind === 'allow_always')
        ) {
          const insertAt = options.findIndex((option) => option.kind === 'allow_once')
          const sessionOption = buildSessionGrantOption(agyDecision.sessionGrant)
          if (insertAt >= 0) options.splice(insertAt + 1, 0, sessionOption)
          else options.unshift(sessionOption)
        }
        const mcpTool = this.agy
          ? permissionMcpTool(asked, agyMcp ?? null)
          : titledMcpTool(asked, toolCall.title)
        this.agyWait?.onCardStart(ctx.params.sessionId)
        this.ompWait?.onCardStart(ctx.params.sessionId)
        let answer: PermissionAnswer
        try {
          const riskDecision =
            agyDecision?.action === 'ask'
              ? agyDecision
              : ompDecision?.action === 'ask'
                ? ompDecision
                : null
          answer = await target.requestPermission(
            {
              toolCallId: ctx.params.toolCall.toolCallId,
              toolEntryId: entryId,
              output,
              options,
              ...(evalShell === 'powershell' ? { shell: evalShell } : {}),
              ...(mcpTool !== undefined ? { mcpTool } : {}),
              ...(riskDecision
                ? {
                    risk: riskDecision.risk,
                    ...(riskDecision.reason ? { reason: riskDecision.reason } : {}),
                  }
                : {}),
              ...(autoReview ? { autoReview } : {}),
              ...(agyAsks.ask ? { mustAsk: true as const } : {}),
            },
            ctx.signal,
          )
        } finally {
          this.agyWait?.onCardEnd(ctx.params.sessionId)
          this.ompWait?.onCardEnd(ctx.params.sessionId)
        }
        const picked = optionAnswer(answer)
        if (picked === 'cancelled') return { outcome: { outcome: 'cancelled' } }
        // 用户点击 Kettu 合成的「本会话总是允许」时记住授权，并把原 allow_once ID 回传给 agy。
        if (
          this.agy &&
          picked.optionId === SESSION_ALLOW_OPTION_ID &&
          agyDecision?.action === 'ask' &&
          agyDecision.sessionGrant &&
          allowOnceId !== null
        ) {
          agyGrants?.add(agyDecision.sessionGrant)
          return { outcome: { outcome: 'selected', optionId: allowOnceId } }
        }
        // Record fine-grained OMP session grant and return allow_once so OMP stays reversible.
        if (
          this.omp &&
          picked.optionId === OMP_SESSION_ALLOW_OPTION_ID &&
          ompDecision?.action === 'ask' &&
          ompDecision.sessionGrant &&
          allowOnceId !== null
        ) {
          ompState?.grants.add(ompDecision.sessionGrant)
          return { outcome: { outcome: 'selected', optionId: allowOnceId } }
        }
        return { outcome: { outcome: 'selected', optionId: picked.optionId } }
      })
      .onRequest(methods.client.elicitation.create, async (ctx) => {
        const sessionId = (ctx.params as { sessionId?: unknown }).sessionId
        // agy's questions are shown in the question card, in the session they were asked in.
        const asked = typeof sessionId === 'string' ? this.targets.get(sessionId) : undefined
        if (this.agy && asksQuestions(this.version) && asked && typeof sessionId === 'string') {
          this.agyWait?.onCardStart(sessionId)
          try {
            const answer = await this.openAsks.run(ctx.params, ctx.signal, (signal) =>
              askInCard(ctx.params, asked, signal, this.version, (message) =>
                hooks.log('info', message, { sessionId }),
              ),
            )
            if (answer) return answer
          } catch (error) {
            if (error instanceof UnsupportedQuestionError) {
              throw RequestError.invalidParams(undefined, error.message)
            }
            throw error
          } finally {
            this.agyWait?.onCardEnd(sessionId)
          }
          if (ctx.params.mode === 'form') {
            const info = describeAgyForm(ctx.params)
            const detail = `unrecognized agy form elicitation (toolCallId=${info.toolCallId ?? 'none'}, keys=${info.keys.join(',') || 'none'})`
            hooks.ignored(sessionId, detail)
            hooks.log('warn', detail, {
              sessionId,
              toolCallId: info.toolCallId,
              keys: info.keys,
            })
            // Returning an RPC error lets agy 1.5.28+ fall back to asking the question in chat
            // instead of silently marking all questions skipped via `{ action: 'decline' }`.
            if (info.toolCallId !== null) {
              throw RequestError.invalidParams(undefined, detail)
            }
            return { action: 'decline' }
          }
        }
        if (
          this.agy &&
          asksQuestions(this.version) &&
          !asked &&
          typeof sessionId === 'string' &&
          this.collectors.has(sessionId) &&
          ctx.params.mode === 'form'
        ) {
          // Decline so agy finishes the ask_question call cleanly inside the collector run instead
          // of falling back to chat prompt text and ending the turn with a pending question.
          hooks.log('info', `agy hidden session ${sessionId} form elicitation declined`)
          return { action: 'decline' }
        }
        if (this.omp && asked && typeof sessionId === 'string') {
          let ompResponse: CreateElicitationResponse | null
          try {
            ompResponse = await this.handleOmpElicitation(sessionId, ctx.params, asked, ctx.signal)
          } catch (error) {
            if (error instanceof UnsupportedQuestionError) {
              throw RequestError.invalidParams(undefined, error.message)
            }
            throw error
          }
          if (ompResponse) return ompResponse
          if (ctx.params.mode === 'form') {
            const info = describeOmpForm(ctx.params)
            const detail = `unrecognized omp form elicitation (keys=${info.keys.join(',') || 'none'})`
            hooks.ignored(sessionId, detail)
            hooks.log('warn', detail, { sessionId, keys: info.keys })
            // Returning an RPC error lets OMP surface the schema mismatch as a tool error instead
            // of falsely aborting the turn as "Ask tool was cancelled by the user".
            throw RequestError.invalidParams(undefined, detail)
          }
        }
        if (this.droid && asked && typeof sessionId === 'string') {
          let answer: CreateElicitationResponse | null
          try {
            answer = await this.openAsks.run(ctx.params, ctx.signal, (signal) =>
              askDroidInCard(ctx.params, {
                fallbackToolCallId: `droid-elicit-${++this.droidElicitationSeq}`,
                target: asked,
                signal,
                agentName: this.hooks.name,
                log: (message) => hooks.log('info', message, { sessionId }),
              }),
            )
          } catch (error) {
            if (error instanceof UnsupportedQuestionError) {
              throw RequestError.invalidParams(undefined, error.message)
            }
            throw error
          }
          if (answer) return answer
          if (ctx.params.mode === 'form') {
            const info = describeDroidForm(ctx.params)
            const detail = `unrecognized droid form elicitation (toolCallId=${info.toolCallId ?? 'none'}, keys=${info.keys.join(',') || 'none'})`
            hooks.ignored(sessionId, detail)
            hooks.log('warn', detail, {
              sessionId,
              toolCallId: info.toolCallId,
              keys: info.keys,
            })
            return { action: 'decline' }
          }
        }
        // Otherwise only a sign-in's page is taken, on the client that asked for that sign-in.
        const page = requestUrlElicitation(ctx.params)
        const signIn = page ? this.signInRequests.get(page.requestId) : undefined
        if (!page || !signIn) {
          hooks.ignored(
            typeof sessionId === 'string' ? sessionId : null,
            `elicitation/create (${String(ctx.params.mode)}) outside a sign-in`,
          )
          return { action: 'decline' }
        }
        if (signIn.signal.aborted) return { action: 'cancel' }
        signIn.openLink(page.url)
        return { action: 'accept' }
      })
      // The sign-in's own `authenticate` answers once it is done.
      .onNotification(methods.client.elicitation.complete, () => {})
      .onNotification(
        'auth/status_update',
        (params: unknown) => params,
        (ctx) => {
          const status = mapReportedAuthStatus(ctx.params)
          if (!status) hooks.ignored(null, 'auth/status_update with an unknown shape')
          else {
            hooks.authState?.(status.state)
            if (status.account) hooks.account(status.account)
          }
        },
      )
      .onNotification(
        '_auth/status_update',
        (params: unknown) => params,
        (ctx) => {
          const account = mapAuthStatus(ctx.params)
          if (account) hooks.account(account)
          else hooks.ignored(null, '_auth/status_update with an unknown shape')
        },
      )
      // Only its per-call usage is read; its status, context and voice updates are not shown.
      .onNotification(
        GOOSE_SESSION_UPDATE,
        (params: unknown) => params,
        (ctx) => this.countGooseCall(ctx.params),
      )
      .onNotification(
        ROUTER_CAPABILITIES_NOTIFICATION,
        (params: unknown) => params,
        (ctx) => this.applyRouterCapabilities(ctx.params),
      )
      .onNotification('*', (ctx) => {
        // `$/cancel_request` is handled by the SDK itself before it reaches here.
        if (!ctx.method.startsWith('$/')) hooks.ignored(null, `notification ${ctx.method}`)
      })
    this.connection = app.connect(this.tap(transport.stream))
    void this.connection.closed.then(() => {
      this.rejectAllPendingPrompts()
    })
    if (!this.agy) {
      this.acpMetrics = new AcpMetrics({
        target: (id) => this.targets.get(id),
        ...(hooks.requestLog ? { log: hooks.requestLog } : {}),
      })
    }
    if (this.agy) {
      this.agyMetrics = new AgyMetrics(
        hooks.agyStepReader ?? agyStepReader(hooks.home, (id) => this.agyAppDataDirOf(id)),
        {
          target: (id) => this.targets.get(id),
        },
      )
      // agy's print mode takes no `--gemini-dir`, so an added agent's runs with its folder as home.
      // Use `display` rather than the session-router wrapper so `-p /skills` invokes `agy` directly.
      const platform = hooks.platform ?? (process.platform as Platform)
      const directCli = agyDirectCli(hooks.spec)
      const directProgram = directCli?.program
      const printArgs = directCli?.args ?? []
      this.agyCleaner =
        hooks.agyCleaner !== undefined
          ? hooks.agyCleaner
          : directCli
            ? createAgySessionCleaner({
                program: directCli.program,
                args: directCli.args,
                env: hooks.env,
                platform,
                ...(hooks.home ? { home: hooks.home } : {}),
              })
            : null
      const agyHome = this.agyHomeDir()
      const estimator =
        hooks.agyContext ??
        new AgyContextEstimator({
          program: directProgram,
          args: printArgs,
          env: hooks.home && hooks.env ? withHome(hooks.env, hooks.home, platform) : hooks.env,
          platform,
          ...(agyHome ? { home: agyHome } : {}),
          ...(hooks.agyGeminiDir ? { geminiDir: hooks.agyGeminiDir } : {}),
          ...(hooks.isBusy ? { canSpawnCli: () => !hooks.isBusy!() } : {}),
          ...(hooks.fetch ? { fetch: hooks.fetch } : {}),
          lazyMcp: () => agySupportsLazyMcp('antigravity', this.version),
          log: (level, message) => hooks.log(level, message),
        })
      this.offersFullAccess = () => this.fullAccess
      this.readLiveLimits = (existingLimits) => this.readAgyLiveLimits(existingLimits)
      this.canForkRewind = (sessionId) => this.canAgyForkRewind(sessionId)
      this.rewindSession = (sessionId, cwd, point) => this.rewindAgySession(sessionId, cwd, point)
      this.readContext = async (sessionId) => {
        const win = this.agyWindows.get(sessionId)
        while (win?.maxGenPromise) await win.maxGenPromise
        const modelAtStart = win?.model ?? null
        const switchAtStart = win?.modelSwitchSeq ?? 0
        const appDataDir =
          this.agyAppDataDirOf(sessionId) ??
          (this.hooks.agyAppDataDir
            ? await this.hooks.agyAppDataDir(sessionId)
            : await resolveAgyAppDataDir(sessionId, hooks.home)) ??
          DEFAULT_AGY_APP_DATA_DIR
        const snapshot = await readAgyContextSnapshot(
          sessionId,
          hooks.home,
          appDataDir,
          Date.now(),
          {
            minGenIdx: win?.minGenIdx ?? null,
          },
        )
        if (win) {
          if (snapshot.maxGenIdx !== null) {
            win.knownMaxGenIdx =
              win.knownMaxGenIdx === null
                ? snapshot.maxGenIdx
                : Math.max(win.knownMaxGenIdx, snapshot.maxGenIdx)
          }
          if (win.model !== modelAtStart || win.modelSwitchSeq !== switchAtStart) return null
          if (snapshot.breakdown && snapshot.breakdown.size > 0) {
            win.effectiveSize = snapshot.breakdown.size
          }
        }
        return snapshot.breakdown
      }
      this.readContextEstimates = (sessionId, cwd) => {
        const opened = this.agyOpened.get(sessionId)
        return estimator.read(cwd, opened?.options.mcpServers ?? [])
      }
      this.cancelTaskPrompt = (sessionId, taskId) =>
        this.agyCommands.get(sessionId)?.cancelPrompt(taskId) ?? null
      this.stopTask = async (sessionId, taskId) => {
        const commands = this.agyCommands.get(sessionId)
        const task = commands?.inspect(taskId)
        if (!commands || !task) {
          throw new AgentRequestError('agent_error', t('session.noBackgroundTask'))
        }
        if (task.status !== 'running') {
          throw new AgentRequestError('agent_error', t('session.backgroundTaskEnded'))
        }
        if (task.entryKind !== 'command') {
          throw new AgentRequestError(
            'agent_error',
            t('session.backgroundTaskNotStoppable', {
              agent: this.hooks.name ?? t('agent.theAgent'),
            }),
          )
        }
        const finalizeEnded = (
          status: Exclude<BackgroundTaskView['status'], 'running'>,
          summary: string | null,
        ): void => {
          commands.markEnded(taskId, status, summary)
          const target = this.targets.get(sessionId)
          if (target) this.showCommands(target, commands)
          this.syncAgyCommandReconciler(sessionId, commands)
          if (!this.prompting.has(sessionId) && !this.runsCommands(sessionId)) {
            this.triggerSwitchPending(sessionId)
          }
        }
        const root = this.sessionProcessRoot(sessionId)
        if (!root) {
          const completed = await this.resolveAgyTaskCompletion(sessionId, taskId, task, commands)
          this.hooks.log(
            'warn',
            `Background agy command ${taskId} has no live session process root; reconciling board state`,
          )
          finalizeEnded(
            completed?.status ?? 'stopped',
            completed?.summary ?? t('session.backgroundTaskAlreadyExited'),
          )
          return
        }
        const control = this.hooks.processControl ?? processControl(this.hooks.platform ?? platform)
        const outcome = await stopCommandInTree(control, root, task.command, task.startedAt, {
          boundProcess: task.boundProcess,
        })
        if (outcome.status === 'exited') {
          const completed = await this.resolveAgyTaskCompletion(sessionId, taskId, task, commands)
          this.hooks.log(
            'info',
            `Background agy command ${taskId} (pid: ${outcome.pid}) had already exited; reconciling board state`,
          )
          finalizeEnded(
            completed?.status ?? 'completed',
            completed?.summary ?? t('session.backgroundTaskAlreadyExited'),
          )
          return
        }
        if (outcome.status === 'missing') {
          const completed = await this.resolveAgyTaskCompletion(sessionId, taskId, task, commands)
          if (completed) {
            this.hooks.log(
              'info',
              `Background agy command ${taskId} confirmed finished via transcript (${completed.status}); reconciling board state`,
            )
            finalizeEnded(
              completed.status,
              completed.summary ?? t('session.backgroundTaskAlreadyExited'),
            )
            return
          }
          // Process is absent from the agent process tree; converge stale running state instead
          // of trapping the entry in a permanent running state on Stop.
          this.hooks.log(
            'warn',
            `Background agy command ${taskId} was not found in the agent process tree; reconciling stale running state`,
          )
          finalizeEnded('stopped', t('session.backgroundTaskAlreadyExited'))
          return
        }
        if (outcome.status === 'ambiguous') {
          throw new AgentRequestError('agent_error', t('session.backgroundTaskProcessAmbiguous'))
        }
        if (outcome.status === 'failed') {
          throw new AgentRequestError(
            'agent_error',
            outcome.failures[0]?.error ?? t('session.backgroundTaskProcessMissing'),
          )
        }
        this.hooks.log(
          'info',
          `Stopped agy background command ${taskId} (pids: ${outcome.pids.join(', ')})`,
        )
        finalizeEnded('stopped', t('session.backgroundTaskStoppedByUser'))
      }
      this.taskLog = async (sessionId, taskId, options) => {
        const commands = this.agyCommands.get(sessionId)
        const task = commands?.inspect(taskId)
        if (!commands || !task) {
          throw new AgentRequestError('agent_error', t('session.noBackgroundTask'))
        }
        if (task.entryKind !== 'command') {
          throw new AgentRequestError(
            'agent_error',
            t('session.noBackgroundTaskOutput', {
              agent: this.hooks.name ?? t('agent.theAgent'),
            }),
          )
        }
        const appDataDir =
          this.agyAppDataDirOf(sessionId) ??
          (this.hooks.agyAppDataDir
            ? await this.hooks.agyAppDataDir(sessionId)
            : await resolveAgyAppDataDir(sessionId, hooks.home)) ??
          DEFAULT_AGY_APP_DATA_DIR
        let logFile =
          resolveSafeAgyTaskLogFile(task.logPath, sessionId, hooks.home, appDataDir) ??
          agyTaskLogFileFromTaskId(task.taskId, sessionId, hooks.home, appDataDir)
        if (!logFile) {
          logFile = await findAgyTaskLogFromTranscript(
            sessionId,
            task.command,
            task.startedAt,
            hooks.home,
            appDataDir,
          )
          if (logFile && commands.setResolvedLogPath(taskId, logFile)) {
            const target = this.targets.get(sessionId)
            if (target) this.showCommands(target, commands)
            this.syncAgyCommandReconciler(sessionId, commands)
            if (!this.prompting.has(sessionId) && !this.runsCommands(sessionId)) {
              this.triggerSwitchPending(sessionId)
            }
          }
        }
        if (!logFile) {
          return {
            output: '',
            startOffset: 0,
            endOffset: 0,
            totalBytes: 0,
            hasEarlier: false,
            logPath: null,
          }
        }
        return await readFileLogSlice(logFile, options, hooks.home)
      }
      this.taskOutput = async (sessionId, taskId) => {
        const slice = await this.taskLog!(sessionId, taskId, { maxBytes: AGY_TASK_OUTPUT_BYTES })
        return { output: slice.output, truncated: slice.hasEarlier }
      }
    }
    if (this.codebuddy) {
      this.readContext = async (sessionId) => this.codebuddyContext.get(sessionId) ?? null
    }
  }

  static connect(transport: AcpTransport | AgentTransport, hooks: AcpHooks): AcpConnection {
    return new AcpConnection(acpTransport(transport), hooks)
  }

  /**
   * 兼容部分 ACP 服务端（如 CodeBuddy 2.189+ 积分结算帧）发出的省略 `used`/`size` 的
   * `usage_update` 通知：在进入 ACP SDK Zod 校验前补 0 并打上省略标记，防止被 SDK 拒为 -32602，
   * 随后由 `mapSessionUpdate` 识别标记并保留已有上下文计数。
   */
  private normalizeIncomingMessage(message: AnyMessage): AnyMessage {
    if (!('method' in message) && 'result' in message) {
      const result = message.result
      if (typeof result === 'object' && result !== null && !Array.isArray(result)) {
        const record = result as Record<string, unknown>
        const models = readHermesSessionModelState(record.models)
        if (models) {
          const meta =
            typeof record._meta === 'object' &&
            record._meta !== null &&
            !Array.isArray(record._meta)
              ? { ...(record._meta as Record<string, unknown>) }
              : {}
          if (!(SESSION_MODELS_META in meta)) {
            meta[SESSION_MODELS_META] = models
            return {
              ...message,
              result: {
                ...record,
                _meta: meta,
              },
            } as AnyMessage
          }
        }
      }
      return message
    }
    if (!('method' in message) || message.method !== methods.client.session.update) return message
    const params = message.params as {
      sessionId?: unknown
      update?: Record<string, unknown>
    } | null
    const update = params?.update
    if (!update || typeof update !== 'object' || update.sessionUpdate !== 'usage_update') {
      return message
    }
    const missingUsed = typeof update.used !== 'number'
    const missingSize = typeof update.size !== 'number'
    if (!missingUsed && !missingSize) return message
    const meta =
      typeof update._meta === 'object' && update._meta !== null
        ? { ...(update._meta as Record<string, unknown>) }
        : {}
    if (missingUsed) meta['sh.kettu/omittedUsed'] = true
    if (missingSize) meta['sh.kettu/omittedSize'] = true
    return {
      ...message,
      params: {
        ...params,
        update: {
          ...update,
          ...(missingUsed ? { used: 0 } : {}),
          ...(missingSize ? { size: 0 } : {}),
          _meta: meta,
        },
      },
    } as AnyMessage
  }

  /** Records traffic, and drops update variants the SDK's schema would reject noisily. */
  private tap(stream: Stream): Stream {
    const hooks = this.hooks
    const readable = stream.readable.pipeThrough(
      new TransformStream<AnyMessage, AnyMessage>({
        transform: (message, controller) => {
          hooks.traffic('in', message)
          const variant = unknownVariant(message)
          if (variant) {
            const params = (message as { params: { sessionId?: unknown; update?: unknown } }).params
            const sessionId = typeof params.sessionId === 'string' ? params.sessionId : null
            const retry = parseAcpRetryUpdate(params.update)
            if (retry && sessionId) {
              this.deliverModelRetry(sessionId, retry)
              return
            }
            if (tryDeliverKimiGoalUpdate(this.kimiGoal, sessionId, params.update)) return
            hooks.ignored(sessionId, `session update ${variant}`)
            return
          }
          controller.enqueue(this.normalizeIncomingMessage(message))
        },
      }),
    )
    const writer = stream.writable.getWriter()
    const writable = new WritableStream<AnyMessage>({
      write: (message) => {
        hooks.traffic('out', message)
        if (this.signIn && 'method' in message && message.method === methods.agent.authenticate) {
          if ('id' in message) this.signInRequests.set(String(message.id), this.signIn)
        }
        return writer.write(message)
      },
      close: () => writer.close(),
      abort: (reason) => writer.abort(reason),
    })
    return { readable, writable }
  }

  private allowWithoutAsking(sessionId: string, options: SessionOptions): void {
    if (this.agy) this.autoAllowed.set(sessionId, agyAutoAllowed(options.mcpServers))
    this.rememberAgyMcpServers(sessionId, options)
  }

  private rememberAgyMcpServers(sessionId: string, options: SessionOptions): void {
    if (this.agy) this.agyMcpServers.set(sessionId, mcpServerNames(options))
  }

  /** Adds the servers agy's own configuration declares, which it runs beside Kettu's. */
  private async readAgyConfigServers(): Promise<boolean> {
    return (this.kettuMcpDisabled = await readAgyMcpState(this.hooks, this.agyConfigServers))
  }

  refreshKettuMcpDisabled(): Promise<boolean> {
    return this.agy ? this.readAgyConfigServers() : Promise.resolve(false)
  }

  /** The names of every MCP server configured for an agy session. */
  private agyKnownMcpServers(sessionId: string): string[] {
    return [
      ...new Set([
        ...(this.agyMcpServers.get(sessionId) ?? []),
        ...(this.agyMcpServers.get(this.agyRootOf(sessionId)) ?? []),
        ...this.agyConfigServers,
      ]),
    ]
  }

  /** 沿子智能体父链查找 agy 会话对应的根会话 ID。 */
  private agyRootOf(sessionId: string): string {
    let root = sessionId
    const seen = new Set<string>()
    while (this.subagentParents.has(root) && !seen.has(root)) {
      seen.add(root)
      root = this.subagentParents.get(root)!
    }
    return root
  }

  /** 获取或创建 agy 根会话共享的「本会话总是允许」记忆对象。 */
  private agyGrantsOf(rootId: string): AgySessionGrants {
    let grants = this.agySessionGrants.get(rootId)
    if (!grants) {
      grants = new AgySessionGrants(process.platform as Platform)
      this.agySessionGrants.set(rootId, grants)
    }
    return grants
  }

  /** 读取 agy 会话（含子智能体继承自父会话）当前生效的权限模式值。 */
  private agyMode(sessionId: string): string | null {
    let id: string | undefined = sessionId
    const seen = new Set<string>()
    while (id && !seen.has(id)) {
      seen.add(id)
      const access = this.agyAccess.get(id)
      if (access?.full) return FULL_ACCESS
      if (access?.managedAuto) return AUTO_MODE
      const mode =
        currentMode(this.targets.get(id)?.context().thread.session.config ?? []) ??
        currentMode(access?.config ?? [])
      if (mode !== null) return mode
      id = this.subagentParents.get(id)
    }
    return null
  }

  /** 判断当前连接是否属于 Antigravity（含多账号实例），其工具调用与能力探测有专属适配。 */
  private get agy(): boolean {
    return (
      !this.fakeAgentProcess &&
      this.hooks.agentId !== undefined &&
      harnessOf(this.hooks.agentId) === 'antigravity'
    )
  }

  private get goose(): boolean {
    return this.hooks.agentId === 'goose'
  }

  private get codebuddy(): boolean {
    return this.hooks.agentId !== undefined && harnessOf(this.hooks.agentId) === 'codebuddy'
  }

  private get omp(): boolean {
    return this.hooks.agentId !== undefined && harnessOf(this.hooks.agentId) === 'omp'
  }

  /** Whether this connection belongs to Factory Droid, including its added agents. */
  private get droid(): boolean {
    return this.hooks.agentId !== undefined && harnessOf(this.hooks.agentId) === 'droid'
  }

  private get grok(): boolean {
    return this.hooks.agentId !== undefined && harnessOf(this.hooks.agentId) === 'grok'
  }

  private get cursor(): boolean {
    return this.hooks.agentId !== undefined && harnessOf(this.hooks.agentId) === 'cursor'
  }

  private get devin(): boolean {
    return this.hooks.agentId !== undefined && harnessOf(this.hooks.agentId) === 'devin'
  }

  private get gemini(): boolean {
    return this.hooks.agentId !== undefined && harnessOf(this.hooks.agentId) === 'gemini'
  }

  private get hermes(): boolean {
    return this.hooks.agentId !== undefined && harnessOf(this.hooks.agentId) === 'hermes'
  }

  private get crow(): boolean {
    return this.hooks.agentId !== undefined && harnessOf(this.hooks.agentId) === 'crow-cli'
  }

  private map(sessionId: string, update: SessionUpdate, ctx: MapperContext): MapperOutput {
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') {
      if (
        this.codebuddy &&
        update.sessionUpdate === 'config_option_update' &&
        !this.codebuddySyncedModels.has(sessionId)
      ) {
        const selection = codebuddyModelSelection(this.config(update.configOptions, null))
        if (selection) this.codebuddyUnsyncedModels.set(sessionId, selection)
      }
      if (
        (this.cursor ||
          isQoderAgent(this.hooks.agentId) ||
          this.devin ||
          this.agy ||
          this.hermes ||
          this.legacyModelSessions.has(sessionId)) &&
        update.sessionUpdate === 'config_option_update'
      ) {
        const mapped = this.config(update.configOptions, null)
        if (mapped.some((option) => option.category === 'model')) {
          this.legacyModelSessions.delete(sessionId)
        }
        const mergedBase = mergeConfig(ctx.thread.session.config, mapped)
        const clampedBase = this.agy ? clampConfigThoughtLevel(mergedBase).config : mergedBase
        let next = this.hermes ? this.withHermesConfig(clampedBase) : clampedBase
        if (this.agy) {
          const access = this.agyAccess.get(sessionId)
          if (access) {
            access.rawMode = currentMode(next) ?? access.rawMode
            access.config = this.formatAgyConfig(next, access, this.pendingState(sessionId, access))
            next = access.config
          }
          this.agySessionConfigs.set(sessionId, next)
        }
        if (this.hermes || this.legacyModelSessions.has(sessionId)) {
          this.sessionModelConfigs.set(sessionId, next)
        }
        return {
          patches: [
            {
              op: 'session.update',
              changes: {
                config: next,
              },
            },
          ],
          effects: [],
        }
      }
      if (this.agy && update.sessionUpdate === 'available_commands_update') {
        if (update.availableCommands.some((cmd) => cmd.name.trim().toLowerCase() === 'usage')) {
          this.agyAcpUsageSupported = true
        }
        const cwd = this.agySkillCwdOf(sessionId)
        const skills = cwd ? this.agySkillsForCwd(cwd) : undefined
        this.agyRawCommands.set(sessionId, { commands: update.availableCommands, skills })
        if (cwd) this.refreshAgySkillsIfStale(cwd)
        return mapSessionUpdate(update, ctx, skills, this.hooks.stackableCommands)
      }
      let mappedUpdate = update
      if (this.agy && update.sessionUpdate === 'usage_update' && !ctx.replaying) {
        const win = this.windowStateOf(sessionId)
        if (
          win.acpSize !== null &&
          update.size !== win.acpSize &&
          update.size !== win.effectiveSize
        ) {
          win.effectiveSize = null
        }
        win.acpSize = update.size
        if (win.effectiveSize !== null && win.effectiveSize > 0) {
          mappedUpdate = { ...update, size: win.effectiveSize }
        }
      }
      const mapped = mapSessionUpdate(mappedUpdate, ctx, undefined, this.hooks.stackableCommands)
      if (this.codebuddy && update.sessionUpdate === 'usage_update') {
        const model = ctx.thread.session.config.find((option) => option.category === 'model')?.value
        const breakdown = parseCodebuddyContextBreakdown(
          update,
          typeof model === 'string' && model ? model : null,
          ctx.now,
          ctx.thread.session.usage?.size ?? 0,
        )
        if (breakdown) {
          this.codebuddyContext.set(sessionId, breakdown)
          if (!ctx.replaying) mapped.effects.push({ kind: 'contextRefresh' })
        }
      }
      return mapped
    }
    if (this.agy && onAgyOwnFiles(update, ctx)) return { patches: [], effects: [] }
    if (this.agy) {
      const plan = agyPlanUpdate(update, ctx)
      if (plan === 'suppress') return { patches: [], effects: [] }
      if (plan !== null) return mapSessionUpdate({ sessionUpdate: 'plan', ...plan }, ctx)
    }
    const shaped = this.agy
      ? fromAgy(
          unwrapAgyMcpTool(update, ctx.scope),
          this.agyKnownMcpServers(sessionId),
          update.content == null && hasToolContent(ctx, update.toolCallId),
        )
      : this.codebuddy
        ? fromCodebuddy(update, ctx)
        : this.naming === 'code'
          ? fromCodeMode(update)
          : update
    const call = ownCall(shaped, this.naming, ctx)
    const out = call ? mapSessionUpdate(call, this.withPlatform(ctx)) : { patches: [], effects: [] }
    const write =
      (this.hooks.agentId === 'fake-agent' || this.fakeAgentProcess) && !ctx.replaying
        ? streamedWrite(update)
        : null
    if (write) out.effects.push(write)
    return out
  }

  private withPlatform(ctx: MapperContext): MapperContext {
    if (ctx.platform !== undefined || this.hooks.platform === undefined) return ctx
    return { ...ctx, platform: this.hooks.platform }
  }

  private async checkAutoAllowPlugin(
    target: SessionTarget,
    rawToolCall: ToolCallUpdate,
    toolCallId: string,
    options: PermissionOption[],
    signal: AbortSignal,
  ): Promise<RequestPermissionResponse | null> {
    if (!target.hasPermissionPlugins?.() || !target.checkPermissionPlugin) return null
    const context = this.withPlatform(target.context())
    const toolCall = peekAskedCall(rawToolCall, this.naming, context)
    const { entryId, output } = mapPermissionToolCall(toolCall, previewContext(context))
    const denied = await target.checkPermissionPlugin(
      { toolCallId, toolEntryId: entryId, output, options },
      signal,
    )
    if (denied === null) return null
    const picked = optionAnswer(denied)
    return picked === 'cancelled'
      ? { outcome: { outcome: 'cancelled' } }
      : { outcome: { outcome: 'selected', optionId: picked.optionId } }
  }

  private agySuggestionOf(sessionId: string): AgySuggestionState {
    let state = this.agySuggestions.get(sessionId)
    if (!state) {
      state = {
        systemMessageStripper: new AgySystemMessageStripper(),
        stripper: new AgySuggestionStripper(),
        messageId: null,
        pendingMarker: null,
        hadReplyText: false,
        isCompact: false,
      }
      this.agySuggestions.set(sessionId, state)
    }
    return state
  }

  /** 在写入线程前原地剥离单条 `entry.add` 中的 agy Swarm CLI 死文案与 `sidecar://` 链接。 */
  private stripSwarmDeadHintInOutput(out: MapperOutput): MapperOutput {
    if (!this.agy || out.patches.length === 0) return out
    let changed = false
    const patches = out.patches.map((patch) => {
      if (patch.op !== 'entry.add' || patch.entry.kind !== 'agent') return patch
      const cleaned = stripAgySwarmDeadHint(patch.entry.markdown)
      if (!cleaned.stripped) return patch
      changed = true
      return {
        ...patch,
        entry: { ...patch.entry, markdown: cleaned.text },
      }
    })
    return changed ? { ...out, patches } : out
  }

  /** 对流式分片拼接后的当前 `agent` 条目补做一次死文案与 `sidecar://` 链接清洗，避免跨 chunk 漏网或入库。 */
  private reconcileAgySwarmDeadHint(target: SessionTarget, messageId?: string | null): void {
    if (!this.agy) return
    const ctx = target.context()
    const thread = ctx.thread
    let entryId: string | null = findMessageEntryId(ctx, 'agent', messageId)
    if (entryId === null) {
      for (let i = thread.order.length - 1; i >= 0; i--) {
        const id = thread.order[i]!
        if (thread.byId[id]?.kind === 'agent') {
          entryId = id
          break
        }
      }
    }
    if (entryId === null) return
    const entry = thread.byId[entryId]
    if (!entry || entry.kind !== 'agent') return
    const cleaned = stripAgySwarmDeadHint(entry.markdown)
    if (!cleaned.stripped || cleaned.text === entry.markdown) return
    target.apply({
      patches: [{ op: 'entry.update', id: entry.id, changes: { markdown: cleaned.text } }],
      effects: [],
    })
  }

  /** 将底层 agy `conversation_id` 映射到 Kettu 内部会话 ID（若已登记）。 */
  private resolveKettuSessionId(conversationId: string, coordinatorId?: string): string | null {
    const direct = this.targets.get(conversationId)?.context().thread.session.id
    if (direct) return direct
    if (coordinatorId) {
      const viaCoord = this.targets.get(coordinatorId)?.context().sessionIdFor(conversationId)
      if (viaCoord) return viaCoord
    }
    for (const target of this.targets.values()) {
      const found = target.context().sessionIdFor(conversationId)
      if (found) return found
    }
    return null
  }

  /** 清理属于指定父会话的已加载子代理标记（父进程重启、关闭或忘记会话时调用）。 */
  private clearLoadedSubagentsOf(parentId: string): void {
    this.loadedSubagents.delete(parentId)
    this.healingSubagents.delete(parentId)
    this.healRetryAfter.delete(parentId)
    for (const childId of [...this.loadedSubagents]) {
      if (this.agyRootOf(childId) === parentId || this.subagentParents.get(childId) === parentId) {
        this.loadedSubagents.delete(childId)
        this.healingSubagents.delete(childId)
        this.healRetryAfter.delete(childId)
      }
    }
  }

  private emitStrippedAgentText(
    sessionId: string,
    target: SessionTarget,
    text: string,
    messageId: string | null,
  ): void {
    if (text === '') return
    if (!target.context().replaying) {
      this.agySuggestions.get(sessionId)?.systemMessageStripper.noteVisibleText(text)
    }
    const chunk: SessionUpdate = {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text },
      ...(messageId !== null ? { messageId } : {}),
    }
    const mapped = this.stripSwarmDeadHintInOutput(
      this.withAccess(sessionId, this.map(sessionId, chunk, target.context())),
    )
    target.apply(mapped)
    this.reconcileAgySwarmDeadHint(target, messageId)
  }

  /** Flushes held text before a non-text update or turn boundary without leaking markers. */
  private flushAgySuggestionBoundary(
    sessionId: string,
    target: SessionTarget | undefined,
    keepPending: boolean,
  ): void {
    if (!this.agy) return
    const state = this.agySuggestions.get(sessionId)
    if (!state) return
    const messageId = state.messageId
    const sysFlushed = state.systemMessageStripper.flushBoundary()
    const pushed = sysFlushed !== '' ? state.stripper.push(sysFlushed) : ''
    const { text: suggestionFlushed, marker } = state.stripper.flushBoundary()
    const text = pushed + suggestionFlushed
    state.messageId = null
    if (text !== '' && target) this.emitStrippedAgentText(sessionId, target, text, messageId)
    else if (target) this.reconcileAgySwarmDeadHint(target, messageId)
    if (!keepPending) {
      state.pendingMarker = null
    } else if (marker !== null && !target?.context().replaying) {
      state.pendingMarker = marker
    }
  }

  /** Finalizes held text at turn end, cancellation/error, or replay/subagent completion. */
  private finishAgySuggestion(
    sessionId: string,
    target: SessionTarget | undefined,
    mode: 'end' | 'abort' | 'replay',
  ): { text: string | null; status: MarkerSuggestStatus } | undefined {
    if (!this.agy) return undefined
    const state = this.agySuggestions.get(sessionId)
    if (!state) return undefined
    const messageId = state.messageId
    const sysFlushed = state.systemMessageStripper.finish(mode)
    const pushed = sysFlushed !== '' ? state.stripper.push(sysFlushed) : ''
    const result = state.stripper.finish(mode)
    const finalText = pushed + result.text
    state.messageId = null
    if (finalText !== '' && target) {
      this.emitStrippedAgentText(sessionId, target, finalText, messageId)
    } else if (target) {
      this.reconcileAgySwarmDeadHint(target, messageId)
    }
    reportAgyStrippedTurn(state.systemMessageStripper, mode, sessionId, target, this.hooks.log)
    const pending = state.pendingMarker
    const hadReplyText = state.hadReplyText
    const isCompact = state.isCompact
    state.pendingMarker = null
    state.hadReplyText = false
    state.isCompact = false
    if (mode !== 'end' || this.subagentParents.has(sessionId)) return undefined
    if (isCompact || !hadReplyText) return undefined
    if (result.status === 'hit') return { text: result.suggestion, status: 'hit' }
    if (result.status === 'malformed') return { text: null, status: 'malformed' }
    if (pending !== null) return { text: pending.suggestion, status: pending.status }
    return { text: null, status: 'miss' }
  }

  private clearAgyCleanResume(sessionId: string): void {
    this.agyRestart.clearCleanResume(sessionId)
  }

  /** Maps and applies one session update, streaming agy text through the marker stripper first. */
  private applyUpdate(sessionId: string, update: SessionUpdate, target: SessionTarget): void {
    if (!this.agy) {
      target.apply(
        this.withAccess(sessionId, this.map(sessionId, update, target.context()), update),
      )
      return
    }
    if (this.agyRestart.shouldSuppressV1(sessionId, update)) return
    const replaying = target.context().replaying
    const replayAction = replaying
      ? this.agyReplayCompaction.onV1Update(sessionId, update, target, () =>
          this.flushAgySuggestionBoundary(sessionId, target, false),
        )
      : 'passthrough'
    if (replayAction === 'handled') return
    const emitCompactionAfter = replayAction === 'emit_after'
    if (!replaying && matchesAgyServerRestartUpdate(update)) {
      // agy stopped all subagents and background tasks when its server restarted; converge both
      // and force a clean re-attach before the next turn so dynamically injected MCPs remount.
      const rootId = this.agyRootOf(sessionId)
      void this.subagents?.reconcileRestarted(rootId)
      this.stopSessionCommandsForRestart(sessionId)
      if (rootId !== sessionId) this.stopSessionCommandsForRestart(rootId)
      this.agyRestart.markNeedsReattach(rootId)
    }
    if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
      const inlineWarning = parseAgyInlineWarning(update.content.text)
      if (inlineWarning !== null) {
        this.flushAgySuggestionBoundary(sessionId, target, false)
        const suppressForRetry =
          !replaying &&
          this.prompting.has(sessionId) &&
          ((isAgyTransientNotFound(inlineWarning) &&
            (this.agyNotFoundRetry.get(sessionId)?.canRetry() ?? false)) ||
            isAgyPoisonedModelError(inlineWarning))
        if (suppressForRetry) {
          this.agyTurnNotice.set(sessionId, { id: null, message: inlineWarning })
          return
        }
        const noticeText = isAgyInlineMediaBudgetError(inlineWarning)
          ? formatAgyInlineMediaBudgetError({
              agent: this.hooks.name,
              version: this.version,
              rawMessage: inlineWarning,
            })
          : inlineWarning
        const ctx = target.context()
        const id = ctx.nextId()
        const out: MapperOutput = { patches: [], effects: [] }
        addEntry(ctx, out, {
          kind: 'notice',
          id,
          severity: 'error',
          title: noticeText,
          after: agentEntryBefore(ctx.thread),
        })
        target.apply(out)
        if (!replaying) this.agyTurnNotice.set(sessionId, { id, message: noticeText })
        return
      }
      if (!replaying && update.content.text !== '') {
        this.agyTurnNotice.delete(sessionId)
        this.agyNotFoundRetry.get(sessionId)?.noteProgress()
      }
      const state = this.agySuggestionOf(sessionId)
      const nextMessageId = update.messageId ?? null
      if (state.messageId !== null && nextMessageId !== null && state.messageId !== nextMessageId) {
        this.flushAgySuggestionBoundary(sessionId, target, !replaying)
      }
      if (nextMessageId !== null) state.messageId = nextMessageId
      if (!replaying && update.content.text !== '') state.hadReplyText = true
      const withoutSystem = state.systemMessageStripper.push(update.content.text)
      const clean = withoutSystem === '' ? '' : state.stripper.push(withoutSystem)
      if (clean === '') return
      if (!replaying && clean.trim() !== '') {
        state.pendingMarker = null
        state.systemMessageStripper.noteVisibleText(clean)
      }
      const filtered: SessionUpdate = {
        ...update,
        content: { ...update.content, text: clean },
      }
      const mapped = this.stripSwarmDeadHintInOutput(
        this.withAccess(sessionId, this.map(sessionId, filtered, target.context())),
      )
      target.apply(mapped)
      this.reconcileAgySwarmDeadHint(target, nextMessageId)
      return
    }
    if (!target.context().replaying && AGY_PROGRESS_UPDATES.has(update.sessionUpdate)) {
      this.agyTurnNotice.delete(sessionId)
      this.agyNotFoundRetry.get(sessionId)?.noteProgress()
    }
    if (AGENT_MESSAGE_BOUNDARIES.has(update.sessionUpdate)) {
      this.flushAgySuggestionBoundary(sessionId, target, !target.context().replaying)
    }
    if (update.sessionUpdate === 'agent_message_chunk' && !replaying) {
      this.agySuggestionOf(sessionId).systemMessageStripper.noteVisibleOutput()
    }
    let effectiveUpdate: SessionUpdate = update
    let mediaBudgetNotice: string | null = null
    if (update.sessionUpdate === 'notice' && update.severity === 'error') {
      const rawMessage = update.description
        ? `${update.title}: ${update.description}`
        : update.title
      const suppressForRetry =
        !replaying &&
        this.prompting.has(sessionId) &&
        ((isAgyTransientNotFound(rawMessage) &&
          (this.agyNotFoundRetry.get(sessionId)?.canRetry() ?? false)) ||
          isAgyPoisonedModelError(rawMessage))
      if (suppressForRetry) {
        this.agyTurnNotice.set(sessionId, { id: null, message: rawMessage })
        return
      }
      const rewritten = rewriteAgyMediaBudgetNotice(update, {
        agent: this.hooks.name,
        version: this.version,
      })
      if (rewritten !== null) {
        mediaBudgetNotice = rewritten.message
        effectiveUpdate = {
          ...update,
          title: rewritten.title,
          description: rewritten.description,
        }
      }
    }
    const mapped = this.withAccess(
      sessionId,
      this.map(sessionId, effectiveUpdate, target.context()),
    )
    if (
      replaying &&
      update.sessionUpdate === 'usage_update' &&
      this.agyReplayCompaction.isPendingUsage(sessionId)
    ) {
      mapped.patches = pendingCompactionUsagePatches(mapped.patches)
    }
    target.apply(mapped)
    if (emitCompactionAfter) {
      this.agyReplayCompaction.markEmittedAfter(sessionId, () => this.showCompaction(sessionId))
    }
    if (
      !replaying &&
      this.prompting.has(sessionId) &&
      update.sessionUpdate === 'notice' &&
      update.severity === 'error'
    ) {
      const added = mapped.patches.find(
        (patch): patch is Extract<typeof patch, { op: 'entry.add' }> =>
          patch.op === 'entry.add' && patch.entry.kind === 'notice',
      )
      const message =
        mediaBudgetNotice ??
        (update.description ? `${update.title}: ${update.description}` : update.title)
      if (message.trim()) {
        this.agyTurnNotice.set(sessionId, { id: added?.entry.id ?? null, message })
      }
    }
  }

  private deliver(sessionId: string, update: SessionUpdate): void {
    if (this.muted.has(sessionId)) return
    this.learnChild(sessionId, update)
    const target = this.targets.get(sessionId)
    this.countChunk(sessionId, update, target)
    if (target) {
      this.notePlanWrite(sessionId, update)
      const replaying = target.context().replaying
      if (
        this.agy &&
        !replaying &&
        update.sessionUpdate === 'agent_message_chunk' &&
        update.content.type === 'text'
      ) {
        const captured = this.agyPromptUsageCapture.get(sessionId)
        if (captured) captured.push(update.content.text)
      }
      const isAgyWarning =
        this.agy &&
        ((update.sessionUpdate === 'agent_message_chunk' &&
          update.content.type === 'text' &&
          parseAgyInlineWarning(update.content.text) !== null) ||
          (update.sessionUpdate === 'notice' && update.severity === 'error'))
      if (isAgyWarning) {
        if (!replaying) this.agyWait?.onWarning(sessionId)
      } else {
        this.agyWait?.onUpdate(sessionId, update, replaying)
      }
      this.ompWait?.onUpdate(sessionId, update, replaying)
      this.kimiGoal?.onUpdate(sessionId, update, target, replaying, this.prompting.has(sessionId))
      this.applyUpdate(sessionId, update, target)
      if (
        !replaying &&
        (update.sessionUpdate === 'agent_message_chunk' ||
          update.sessionUpdate === 'agent_thought_chunk' ||
          update.sessionUpdate === 'tool_call' ||
          update.sessionUpdate === 'tool_call_update' ||
          update.sessionUpdate === 'compaction_update' ||
          update.sessionUpdate === 'compaction_summary_chunk')
      ) {
        this.agyStreamRetry?.onActivity(sessionId)
      }
      this.noteCommand(sessionId, update, target)
      this.subagents?.noted(sessionId, update, replaying)
      this.agySwarm?.noted(sessionId, update, replaying)
      this.agyMetrics?.onUpdate(sessionId, update, replaying)
      if (!replaying && this.acpMetrics) {
        if (
          update.sessionUpdate === 'agent_message_chunk' ||
          update.sessionUpdate === 'agent_thought_chunk'
        ) {
          this.acpMetrics.onOutput(sessionId, update.sessionUpdate === 'agent_thought_chunk')
        } else if (
          update.sessionUpdate === 'tool_call' ||
          update.sessionUpdate === 'tool_call_update'
        ) {
          const done = update.status === 'completed' || update.status === 'failed'
          this.acpMetrics.onToolState(sessionId, update.toolCallId, done)
        } else if (
          this.codebuddy &&
          update.sessionUpdate === 'usage_update' &&
          this.prompting.has(sessionId)
        ) {
          const call = codebuddyCallSpeed(update, this.acpMetrics.showedThought(sessionId))
          if (call) this.acpMetrics.onTimedCall(sessionId, call)
        }
      }
      return
    }
    const collector = this.collectors.get(sessionId)
    if (collector) {
      collector.onUpdate(update)
      return
    }
    if (this.unregistered.has(sessionId)) {
      this.hooks.ignored(sessionId, 'update for a session Kettu closed')
      return
    }
    const now = Date.now()
    for (const [id, entry] of this.pending) {
      if (now - entry.at > PENDING_TTL_MS) {
        this.pending.delete(id)
        this.hooks.ignored(id, `${entry.updates.length} updates for a session Kettu does not have`)
      }
    }
    let entry = this.pending.get(sessionId)
    if (!entry) {
      if (this.pending.size >= PENDING_SESSIONS) {
        this.hooks.ignored(sessionId, 'update for an unknown session')
        return
      }
      entry = { at: now, updates: [] }
      this.pending.set(sessionId, entry)
    }
    if (entry.updates.length < PENDING_UPDATES) entry.updates.push(update)
    if (this.agy && isActiveSubagentUpdate(update)) {
      this.maybeHealUnloadedSubagent(sessionId)
    }
  }

  /**
   * Re-attaches an unloaded agy subagent when live streaming updates keep arriving on the same
   * connection, preventing updates from sitting in `pending` until `PENDING_TTL_MS` drops them.
   */
  private maybeHealUnloadedSubagent(childId: string): void {
    if (this.isClosed || this.healingSubagents.has(childId) || this.unregistered.has(childId)) {
      return
    }
    if (this.subagents?.isKilled(childId)) return
    const now = Date.now()
    const retryAfter = this.healRetryAfter.get(childId)
    if (retryAfter !== undefined && now < retryAfter) return

    let parentId = this.subagents?.parentOf(childId) ?? this.subagentParents.get(childId) ?? null
    let parentTarget = parentId ? this.targets.get(parentId) : undefined
    const rootId = parentId ? this.agyRootOf(parentId) : null
    if (parentId && !parentTarget && rootId && rootId !== parentId) {
      parentTarget = this.targets.get(rootId)
    }
    if (!parentTarget) {
      for (const [candidateId, target] of this.targets) {
        if (target.hasSubagent?.(childId)) {
          parentId ??= candidateId
          parentTarget = target
          break
        }
      }
    }
    if (!parentId || !parentTarget?.prepareSubagent) return

    const targetParentId = parentId
    const prepare = parentTarget.prepareSubagent
    const needsParentHeal =
      rootId !== null && targetParentId !== rootId && !this.targets.has(targetParentId)
    this.healingSubagents.add(childId)
    void (async () => {
      try {
        if (needsParentHeal) {
          await prepare(targetParentId)
        }
        await prepare(childId)
        if (this.isClosed || this.unregistered.has(childId)) return
        if (!this.targets.has(childId)) {
          this.healRetryAfter.set(childId, Date.now() + SUBAGENT_HEAL_RETRY_MS)
          return
        }
        this.healRetryAfter.delete(childId)
        this.subagents?.reviveFromLiveUpdate(childId, targetParentId)
      } catch (error) {
        this.healRetryAfter.set(childId, Date.now() + SUBAGENT_HEAL_RETRY_MS)
        this.hooks.log(
          'warn',
          `Could not re-attach unloaded agy sub-agent ${childId}: ${(error as Error).message}`,
        )
      } finally {
        this.healingSubagents.delete(childId)
      }
    })()
  }

  /** Adds a model call's tokens that a chunk of a turn in flight carries, never a replayed one's. */
  private countChunk(sessionId: string, update: SessionUpdate, target?: SessionTarget): void {
    if (!this.prompting.has(sessionId) || target?.context().replaying) return
    const tokens = chunkTokens(update)
    if (!tokens) return
    this.chunkUsage.set(sessionId, addTokenTotals(this.chunkUsage.get(sessionId) ?? null, tokens))
    this.acpMetrics?.onStepTokens(sessionId, tokens)
  }

  /** Adds a model call of a goose turn in flight, each message once, never a replayed one's. */
  private countGooseCall(params: unknown): void {
    const sessionId = (params as { sessionId?: unknown } | null | undefined)?.sessionId
    if (typeof sessionId !== 'string' || !this.prompting.has(sessionId)) return
    if (this.targets.get(sessionId)?.context().replaying) return
    const call = gooseCallUsage(params)
    if (!call) return
    const turn = this.gooseCalls.get(sessionId) ?? { tokens: null, ids: new Set<string>() }
    if (call.messageId !== null) {
      if (turn.ids.has(call.messageId)) return
      turn.ids.add(call.messageId)
    }
    const tokens = mapTokenTotals(call.usage)
    if (tokens) {
      turn.tokens = addTokenTotals(turn.tokens, tokens)
      this.acpMetrics?.onStepTokens(sessionId, tokens)
    }
    this.gooseCalls.set(sessionId, turn)
  }

  private learnChild(sessionId: string, update: SessionUpdate): void {
    const child = (
      update._meta as Record<string, { id?: unknown } | undefined> | null | undefined
    )?.[CHILD_SESSION_META]
    const id = child?.id
    if (typeof id !== 'string' || id === sessionId || this.children.get(id) === sessionId) {
      return
    }
    this.children.delete(id)
    this.children.set(id, sessionId)
    if (this.children.size > CHILD_SESSIONS) {
      this.children.delete(this.children.keys().next().value!)
    }
  }

  /** The session `id` runs under: its own if Kettu has it, else as OpenCode reported it. */
  rootOf(id: string): string {
    return this.targets.has(id) ? id : (this.children.get(id) ?? id)
  }

  /** Routes a session's updates to `target`, first replaying any that arrived early. */
  register(sessionId: string, target: SessionTarget): void {
    this.targets.set(sessionId, target)
    this.unregistered.delete(sessionId)
    this.healRetryAfter.delete(sessionId)
    const early = this.pending.get(sessionId)
    if (!early) return
    this.pending.delete(sessionId)
    const replaying = target.context().replaying
    for (const update of early.updates) {
      this.applyUpdate(sessionId, update, target)
      this.subagents?.noted(sessionId, update, replaying)
      this.agySwarm?.noted(sessionId, update, replaying)
      this.agyMetrics?.onUpdate(sessionId, update, replaying)
    }
  }

  unregister(sessionId: string, target?: SessionTarget, options?: { unload?: boolean }): void {
    if (target && this.targets.get(sessionId) !== target) return
    this.targets.delete(sessionId)
    if (options?.unload) return
    this.pending.delete(sessionId)
    this.healingSubagents.delete(sessionId)
    this.healRetryAfter.delete(sessionId)
    this.prompting.delete(sessionId)
    this.cancelPendingPrompts(sessionId)
    this.cancelTraces.delete(sessionId)
    const access = this.agyAccess.get(sessionId)
    if (access) access.pending = null
    this.agyPlans.delete(sessionId)
    this.clearAgyPlanTimer(sessionId)
    this.agyBuildModes.delete(sessionId)
    this.stopAgyCommandReconciler(sessionId)
    this.agyCommands.get(sessionId)?.dispose()
    this.agyCommands.delete(sessionId)
    this.sessionProcesses.delete(sessionId)
    this.agySkillCwds.delete(sessionId)
    this.agyRawCommands.delete(sessionId)
    if (this.agyUsageGuest && this.agyUsageGuest.pid !== null) {
      const stillAlive = [...this.sessionProcesses.values()].some(
        (proc) => proc.pid === this.agyUsageGuest?.pid,
      )
      if (!stillAlive) this.agyUsageGuest = null
    }
    this.agyPromptUsageCapture.delete(sessionId)
    this.agyBoundProbed.delete(sessionId)
    this.agyMetrics?.forget(sessionId)
    this.acpMetrics?.forget(sessionId)
    this.agyWait?.forget(sessionId)
    this.agyStreamRetry?.forget(sessionId)
    this.ompWait?.forget(sessionId)
    this.kimiGoal?.forget(sessionId)
    this.agySwarm?.forget(sessionId)
    this.clearLoadedSubagentsOf(sessionId)
    this.agyWindows.delete(sessionId)
    this.codebuddyContext.delete(sessionId)
    this.codebuddyUnsyncedModels.delete(sessionId)
    this.codebuddySyncedModels.delete(sessionId)
    this.agySuggestions.delete(sessionId)
    this.agyPendingCompact.delete(sessionId)
    this.agyReplayCompaction.reset(sessionId)
    this.agyRestart.forget(sessionId)
    this.unregistered.add(sessionId)
    if (this.unregistered.size > CLOSED_SESSIONS) {
      this.unregistered.delete(this.unregistered.values().next().value!)
    }
  }

  /** Updates for a session Kettu closed wait for its next register again, like early ones. */
  reopen(sessionId: string): void {
    this.unregistered.delete(sessionId)
  }

  get closed(): Promise<void> {
    return this.connection.closed
  }

  get isClosed(): boolean {
    return this.connection.signal.aborted
  }

  get systemPromptAppend(): boolean {
    return this.appendsSystemPrompt
  }

  get reportsBack(): boolean {
    return this.agy
  }

  close(): void {
    this.configQueues.clear()
    this.rejectAllPendingPrompts()
    this.cancelTraces.clear()
    this.prompting.clear()
    for (const timer of this.agyPlanTimers.values()) clearTimeout(timer)
    this.agyPlanTimers.clear()
    for (const timer of this.agyCommandReconcilers.values()) clearInterval(timer)
    this.agyCommandReconcilers.clear()
    this.agyReconciling.clear()
    for (const commands of this.agyCommands.values()) commands.dispose()
    this.agyCommands.clear()
    this.sessionProcesses.clear()
    this.agySkillCwds.clear()
    this.agySkillNames.clear()
    this.agySkillScans.clear()
    this.agyRawCommands.clear()
    this.agyBoundProbed.clear()
    this.agyUsageGuest = null
    this.agyPromptUsageCapture.clear()
    this.agyMetrics?.stop()
    this.acpMetrics?.stop()
    this.agyWait?.stop()
    this.agyStreamRetry?.stop()
    this.ompWait?.stop()
    this.kimiGoal?.stop()
    this.agySwarm?.stop()
    this.loadedSubagents.clear()
    this.healingSubagents.clear()
    this.healRetryAfter.clear()
    this.agyWindows.clear()
    this.agySuggestions.clear()
    this.agyPendingCompact.clear()
    this.agyReplayCompaction.clear()
    for (const retry of this.agyNotFoundRetry.values()) retry.close()
    this.agyNotFoundRetry.clear()
    this.agyRestart.clear()
    this.agySessionConfigs.clear()
    this.agyPoisonedSessions.clear()
    this.grokAccess.clear()
    this.ompAccess.clear()
    this.cursorBooleanSelects.clear()
    this.legacyModelSessions.clear()
    this.sessionModelConfigs.clear()
    this.codebuddyUnsyncedModels.clear()
    this.codebuddySyncedModels.clear()
    this.hermesConfigOption = null
    this.connection.close()
    this.transport.close()
  }

  private config(
    options: Parameters<typeof mapConfig>[0],
    modes: Parameters<typeof mapConfig>[1],
    meta?: Record<string, unknown> | null,
  ): ConfigOption[] {
    const mapped = normalizeQoderConfig(mapConfig(options, modes), this.hooks.agentId)
    applySessionModelsMeta(mapped, meta)
    if (this.cursor) return normalizeCursorConfig(mapped, this.cursorBooleanSelects)
    if (this.agy) return sanitizeAgyModelChoices(mapped)
    if (this.devin) return nameDevinModels(mapped, this.devinEfforts)
    return mapped
  }

  private async call<T>(run: () => Promise<T>): Promise<T> {
    const startedAt = Date.now()
    try {
      return await run()
    } catch (error) {
      throw await this.toAsyncError(error, startedAt)
    }
  }

  private withCursorWorkspaceTrust<T>(
    cwd: string,
    options: SessionOptions,
    run: () => Promise<T>,
  ): Promise<T> {
    return runWithCursorWorkspaceTrust(
      {
        isCursor: this.cursor,
        cwd,
        hidden: options.hidden,
        env: this.hooks.env,
        home: this.hooks.home,
        platform: this.hooks.platform,
        log: (level, message) => this.hooks.log(level, message),
      },
      run,
    )
  }

  private async withCrowMcpDiagnostic<T>(run: () => Promise<T>): Promise<T> {
    if (!this.crow) return run()
    const stderrMark = this.hasAttemptedCrowSession ? (this.hooks.stderr?.mark() ?? 0) : 0
    this.hasAttemptedCrowSession = true
    try {
      return await run()
    } catch (error) {
      if (!(error instanceof AgentRequestError)) throw error
      throw await resolveCrowMcpSessionError(error, {
        agentId: this.hooks.agentId,
        agentName: this.hooks.name,
        platform: this.hooks.platform,
        stderr: this.hooks.stderr,
        stderrMark,
        ...(this.hooks.crowMcpStderrSettleMs !== undefined
          ? { settleMs: this.hooks.crowMcpStderrSettleMs }
          : {}),
      })
    }
  }

  private async toAsyncError(error: unknown, sinceMs: number): Promise<AgentRequestError> {
    return this.verifyAgyAuthError(this.toError(error), sinceMs)
  }

  private agyHomeDir(): string | null {
    const platform = this.hooks.platform ?? (process.platform as Platform)
    const explicit = this.hooks.home?.trim()
    if (explicit) return explicit
    if (!this.hooks.env) return null
    if (platform === 'win32') {
      const profile = getEnv(this.hooks.env, 'USERPROFILE', platform)?.trim()
      if (profile) return profile
    }
    const envHome = getEnv(this.hooks.env, 'HOME', platform)?.trim()
    return envHome || null
  }

  private hasConcurrentAgySession(sessionId: string, pid: number): boolean {
    if (this.subagents?.running(sessionId) === true) return true
    for (const otherId of this.prompting.keys()) {
      if (otherId === sessionId) continue
      if (this.agyWait?.isWaiting(otherId) === true) continue
      if (this.sessionProcessRoot(otherId)?.pid === pid) return true
    }
    return false
  }

  private deliverModelRetry(sessionId: string, effect: ModelRetryEffect): void {
    if (this.muted.has(sessionId) || this.isClosed) return
    const target = this.targets.get(sessionId)
    if (!target || target.context().replaying) return
    target.apply({ patches: [], effects: [effect] })
  }

  private async verifyAgyAuthError(
    mapped: AgentRequestError,
    sinceMs: number,
  ): Promise<AgentRequestError> {
    if (!this.agy || mapped.kind !== 'auth_required' || mapped.code !== AUTH_REQUIRED) {
      return mapped
    }
    if (isAgyExplicitAuthRejection(mapped.message)) return mapped
    const platform = this.hooks.platform ?? (process.platform as Platform)
    const home =
      this.hooks.home ??
      (this.hooks.env
        ? (getEnv(this.hooks.env, platform === 'win32' ? 'USERPROFILE' : 'HOME', platform) ?? null)
        : null)
    if (!home) return mapped
    const fileTokenRequired =
      this.hooks.home !== undefined ||
      (this.hooks.env !== undefined && getEnv(this.hooks.env, AGY_FILE_TOKEN_ENV, platform) === '1')
    const pids: number[] = []
    if (this.hooks.process?.pid) pids.push(this.hooks.process.pid)
    for (const proc of this.sessionProcesses.values()) pids.push(proc.pid)
    const transient = await detectAgyRecentAcpTransientNetworkError({
      home,
      platform,
      sinceMs,
      fileTokenRequired,
      pids,
      appDataDirs: [...this.agyAppDataDirs.values()],
    })
    if (transient === null) return mapped
    this.hooks.log(
      'warn',
      `agy returned bare -32000 while recent acp-server log recorded a transient network error; keeping signed-in state: ${transient}`,
    )
    return new AgentRequestError('agent_error', transient, mapped.code, mapped.data)
  }

  private toError(error: unknown): AgentRequestError {
    if (error instanceof AgentRequestError) return error
    if (error instanceof RequestError) {
      const moved = this.hooks.movedAccounts
      if (moved?.refusal.test(error.message)) {
        this.hooks.accountRefused?.()
        return new AgentRequestError('agent_error', t(moved.refused), error.code, {
          movedTo: moved.to,
          refusal: error.message,
        })
      }
      if (this.hooks.agentId && harnessOf(this.hooks.agentId) === 'antigravity') {
        const refreshError = agyRefreshFailureText(error)
        if (refreshError !== null) {
          return new AgentRequestError(
            'auth_required',
            t('agent.antigravityTokenRefreshFailed', {
              agent: this.hooks.name ?? 'Google Antigravity',
              detail: refreshError.slice(0, 180),
            }),
            error.code,
            error.data,
          )
        }
        const mediaBudgetError = agyInlineMediaBudgetErrorText(error, {
          agent: this.hooks.name,
          version: this.version,
        })
        if (mediaBudgetError !== null) {
          return new AgentRequestError('agent_error', mediaBudgetError, error.code, error.data)
        }
        const transientError = agyTransientNetworkText(error)
        if (transientError !== null) {
          return new AgentRequestError('agent_error', transientError, error.code, error.data)
        }
      }
      if (error.code === AUTH_REQUIRED) {
        const formatted = formatRpcErrorMessage(error)
        if (isTransientOrProxyNetworkError(error) || isTransientOrProxyNetworkError(formatted)) {
          return new AgentRequestError('agent_error', formatted, error.code, error.data)
        }
        return new AgentRequestError('auth_required', formatted, error.code, error.data)
      }
      // glm-acp-agent throws an uncoded Error when Z_AI_API_KEY and credentials.json are both absent.
      if (this.hooks.agentId && harnessOf(this.hooks.agentId) === 'glm') {
        const missingKey = glmMissingKeyText(error)
        if (missingKey !== null) {
          return new AgentRequestError('auth_required', missingKey, error.code, error.data)
        }
      }
      return new AgentRequestError('agent_error', routerText(error), error.code, error.data)
    }
    if (this.connection.signal.aborted) {
      return new AgentRequestError('closed', 'The agent connection closed')
    }
    return new AgentRequestError('agent_error', (error as Error)?.message ?? String(error))
  }

  async initialize(appVersion: string, signal?: AbortSignal): Promise<AgentInit> {
    if (this.gemini) {
      const auth = await inspectGeminiSavedAuth({
        env: this.hooks.env,
        home: this.hooks.home,
        platform: this.hooks.platform,
      })
      if (!auth.ok) throw geminiOAuthAuthError(auth.reason)
    }
    const init: InitializeResponse = await this.call(() =>
      this.connection.agent.request(
        methods.agent.initialize,
        {
          protocolVersion: PROTOCOL_VERSION,
          clientInfo: { name: 'Kettu', title: 'Kettu', version: appVersion },
          clientCapabilities: v1ClientCapabilities(this.hooks.agentId),
        },
        signal ? { cancellationSignal: signal } : undefined,
      ),
    )
    if (init.protocolVersion !== 1) {
      throw new Error(
        t('agent.protocolVersion', {
          agent: this.hooks.name ?? t('agent.theAgent'),
          version: String(init.protocolVersion),
        }),
      )
    }
    const caps = init.agentCapabilities ?? {}
    const session = caps.sessionCapabilities ?? {}
    const canListSessions = session.list != null
    const canForkAtMessage =
      session.fork != null &&
      (forksAtMessage(init.agentInfo) || acpDeclaresForkAtMessage(session.fork, caps._meta))
    const initialConfig = initModelConfig(init._meta, this.hooks.agentId)
    const result: AgentInit = {
      protocolVersion: init.protocolVersion,
      name: init.agentInfo?.title ?? init.agentInfo?.name ?? null,
      version: init.agentInfo?.version ?? null,
      capabilities: {
        loadSession: caps.loadSession === true,
        listSessions: canListSessions,
        // ACP v1 声明 `session.list` 时默认开启跨目录列表能力，若上游 CLI 拒绝缺 `cwd` 则由会话层降级。
        listAllSessions: canListSessions,
        resumeSession: session.resume != null,
        closeSession: session.close != null,
        deleteSession: session.delete != null,
        forkSession: session.fork != null,
        forkAtMessage: canForkAtMessage,
        ...(this.agy && canForkAtMessage ? { rewind: true } : {}),
        ownTitles: ownTitles(init.agentInfo),
        logout: caps.auth?.logout != null,
        authStatus: caps.auth?.status != null,
        // `_session/steering`, an extension advertised in the response's own `_meta`; agy takes a
        // prompt into the running turn instead.
        steering:
          (init._meta as { steering?: { supported?: unknown } } | null | undefined)?.steering
            ?.supported === true ||
          (this.agy && steersAgy(init.agentInfo?.version ?? null)),
        additionalDirectories: Boolean(session.additionalDirectories),
        mcpHttp:
          caps.mcpCapabilities?.http === true || takesHttpUndeclared(this.hooks.agentId, init),
        mcpSse: caps.mcpCapabilities?.sse === true,
        // Every ACP agent takes stdio servers; the others it declares.
        mcpStdio: true,
        // Do not advertise embeddedMedia for agy: OpenAI-wire-protocol models reject inline binary
        // resource blobs (such as application/pdf) and poison the session history; resource links
        // let agy read attached files on demand without breaking those backends.
        prompt: {
          image: caps.promptCapabilities?.image === true,
          audio: caps.promptCapabilities?.audio === true,
          embeddedContext: caps.promptCapabilities?.embeddedContext === true,
        },
      },
      authMethods: (init.authMethods ?? []).map(authMethod),
      ...(initialConfig ? { initialConfig } : {}),
      raw: init.agentCapabilities ?? null,
    }
    this.version = result.version
    this.agyAcpUsageSupported =
      this.agy && versionAtLeast(result.version, ANTIGRAVITY_ACP_USAGE_VERSION)
    this.canCloseSession = result.capabilities.closeSession
    this.canResumeSession = result.capabilities.resumeSession
    this.canLoadSession = result.capabilities.loadSession
    this.initCapabilities = {
      closeSession: result.capabilities.closeSession,
      deleteSession: result.capabilities.deleteSession,
    }
    this.appendsSystemPrompt = this.agy && takesSystemPromptAppend(result.version, caps)
    this.supportsAdditionalDirectories = result.capabilities.additionalDirectories === true
    this.naming = mcpNaming(init.agentInfo)
    this.fakeAgentProcess = init.agentInfo?.name === 'fake-agent'
    if (this.agy) await this.readAgyConfigServers()
    this.applyRouterFlags(this.routerCapabilitiesMeta ?? init._meta)
    this.subagents?.stop()
    this.subagents =
      this.agy && followsSubagents(result.version)
        ? new AgySubagents(
            this.hooks.agyStore ??
              agyStore(
                this.hooks.agyGeminiDir
                  ? agyStoreFileInGeminiDir(this.hooks.agyGeminiDir)
                  : agyStoreFile(this.hooks.home),
                (parentId) => {
                  const dir = this.agyAppDataDirOf(parentId)
                  if (!dir) return undefined
                  return this.hooks.agyGeminiDir
                    ? agyStoreFileInGeminiDir(this.hooks.agyGeminiDir, dir)
                    : agyStoreFile(this.hooks.home, dir)
                },
              ),
            {
              target: (id) => this.targets.get(id),
              prompting: (id) => this.prompting.has(id),
              waitingBackground: (id) => this.agyWait?.isWaiting(id) === true,
              hasStored: (childId, parentId) =>
                this.targets.get(parentId)?.hasSubagent?.(childId) === true,
              prepareLive: async (childId, parentId) => {
                await this.targets.get(parentId)?.prepareSubagent?.(childId)
              },
              load: (childId, parentId, quiet) => this.loadSubagent(childId, parentId, quiet),
              settled: (id) => {
                this.triggerSwitchPending(id)
              },
              childEnded: (parentId, childId) => {
                this.finishAgySuggestion(childId, this.targets.get(childId), 'replay')
                const commands = this.agyCommands.get(parentId)
                const target = this.targets.get(parentId)
                if (commands && target && commands.onSenderEvent(childId, Date.now())) {
                  this.showCommands(target, commands)
                  if (!this.prompting.has(parentId) && !this.runsCommands(parentId)) {
                    this.triggerSwitchPending(parentId)
                  }
                }
              },
              childStateChanged: (parentId) => {
                void this.agySwarm?.refresh(this.agyRootOf(parentId))
              },
              swarmMemberFor: (childId, parentId, agentName) => {
                const rootId = this.agyRootOf(parentId)
                const snap = this.agySwarm?.snapshotOf(rootId)
                if (!snap) return null
                const matched =
                  snap.members.find(
                    (m) => m.role !== 'coordinator' && m.conversationId === childId,
                  ) ??
                  (agentName
                    ? snap.members.find((m) => m.role !== 'coordinator' && m.name === agentName)
                    : undefined)
                if (!matched) return null
                const diskState = this.agySwarm?.diskMemberStateOf(
                  rootId,
                  matched.conversationId || childId,
                  matched.name,
                )
                return {
                  name: matched.name,
                  role: inferSwarmWorkerRole(matched.name, matched.role),
                  model: matched.model,
                  workspaceMode: matched.workspaceMode,
                  killed: matched.state === 'killed' || diskState === 'killed',
                  state: diskState ?? matched.state,
                }
              },
              log: (level, message) => this.hooks.log(level, message),
            },
          )
        : null
    if (this.subagents) {
      const subagents = this.subagents
      void this.connection.closed.then(() => subagents.stop({ converge: true }))
    }
    this.agySwarm?.stop()
    this.agySwarm = this.agy
      ? new AgySwarm({
          home: this.hooks.home,
          appDataDirOf: (id) => this.agyAppDataDirOf(id),
          rootOf: (id) => this.agyRootOf(id),
          sessionIdFor: (convId) => this.resolveKettuSessionId(convId),
          memberRuntimeState: (convId, coordinatorId) => {
            if (this.prompting.has(convId)) {
              if (convId === coordinatorId && this.agyWait?.isWaiting(convId)) {
                return { running: false }
              }
              return { running: true, directPrompting: true }
            }
            if (convId === coordinatorId) return { running: false }
            return this.subagents?.memberState(convId) ?? null
          },
          onSnapshot: (coordinatorId, snapshot) => {
            this.targets.get(coordinatorId)?.apply({
              patches: [{ op: 'session.update', changes: { swarm: snapshot } }],
              effects: [],
            })
            this.subagents?.syncSwarmSnapshot(
              coordinatorId,
              snapshot,
              this.agySwarm?.diskMemberStatesOf(coordinatorId) ?? undefined,
            )
          },
          onMemberDiskWake: (_coordinatorId, conversationIds) => {
            for (const convId of conversationIds) {
              this.subagents?.noteSwarmMemberDiskWake(convId)
            }
          },
          log: (level, message) => this.hooks.log(level, message),
          debounceMs: this.hooks.agySwarmDebounceMs,
          pollMs: this.hooks.agySwarmPollMs,
        })
      : null
    if (this.agySwarm) {
      const swarm = this.agySwarm
      void this.connection.closed.then(() => swarm.stop())
    }
    this.agyWait?.stop()
    this.agyWait =
      this.agy && steersAgy(result.version)
        ? new AgyBackgroundWait({
            tailReader:
              this.hooks.agyTailReader !== undefined
                ? this.hooks.agyTailReader
                : agyTailReader(this.hooks.home, (id) => this.agyAppDataDirOf(id)),
            hasActiveBackground: (sessionId) =>
              this.agyCommands.get(sessionId)?.hasActiveBackground === true ||
              this.subagents?.running(sessionId) === true,
            settleMs: this.hooks.agyWaitSettleMs,
            fallbackMs: this.hooks.agyWaitFallbackMs,
            retryDelaysMs: this.hooks.agyWaitRetryDelaysMs,
            onWaitingChange: (sessionId, waiting, reason) => {
              const target = this.targets.get(sessionId)
              if (!target) return
              if (waiting) {
                this.flushAgySuggestionBoundary(sessionId, target, true)
                // What became of one that was stopped shows only once its prompt ends.
                if (!this.cancelTraces.has(sessionId)) this.agyPendingCompact.end(sessionId)
              }
              const commands = this.agyCommands.get(sessionId)
              if (commands) {
                const now = Date.now()
                const changed = waiting
                  ? commands.setWaiting(true, now)
                  : reason === 'activity'
                    ? commands.onWakeup(now) || commands.setWaiting(false, now)
                    : commands.setWaiting(false, now)
                if (waiting) this.bindBackgroundCommands(sessionId, commands)
                if (changed) this.showCommands(target, commands)
                this.syncAgyCommandReconciler(sessionId, commands)
              }
              target.apply({
                patches: [],
                effects: [{ kind: 'waitingBackground', waiting }],
              })
              const rootId = this.agyRootOf(sessionId)
              if (this.agySwarm?.snapshotOf(rootId)) {
                void this.agySwarm.refresh(rootId)
              }
            },
          })
        : null
    if (this.agyWait) {
      const wait = this.agyWait
      void this.connection.closed.then(() => wait.stop())
    }
    this.agyStreamRetry?.stop()
    this.agyStreamRetry = this.agy
      ? new AgyStreamRetryWatcher({
          home: () => this.agyHomeDir(),
          platform: this.hooks.platform,
          processOf: (sessionId) => this.sessionProcessRoot(sessionId),
          appDataDirOf: (sessionId) => this.agyAppDataDirOf(sessionId),
          isWaitingBackground: (sessionId) => this.agyWait?.isWaiting(sessionId) === true,
          hasConcurrentSession: (sessionId, pid) => this.hasConcurrentAgySession(sessionId, pid),
          emit: (sessionId, effect) => this.deliverModelRetry(sessionId, effect),
          pollMs: this.hooks.agyStreamRetryPollMs,
        })
      : null
    if (this.agyStreamRetry) {
      const retryWatcher = this.agyStreamRetry
      void this.connection.closed.then(() => retryWatcher.stop())
    }
    this.ompWait?.stop()
    this.ompWait = this.omp
      ? new OmpBackgroundWait({
          settleMs: this.hooks.ompWaitSettleMs,
          onTasksChange: (sessionId, tasks, running) => {
            const target = this.targets.get(sessionId)
            if (!target) return
            const ctx = target.context()
            const resolved = tasks.map((task) => {
              if (!task.entryId) return task
              const entryId = findToolEntryId(ctx, task.id)
              return entryId && entryId !== task.entryId ? { ...task, entryId } : task
            })
            target.apply({
              patches: [],
              effects: [
                { kind: 'tasks', tasks: resolved },
                { kind: 'backgroundRunning', running, listed: false },
              ],
            })
          },
          onWaitingChange: (sessionId, waiting) => {
            const target = this.targets.get(sessionId)
            if (!target) return
            const effects: MapperEffect[] = []
            if (waiting) {
              const ctx = target.context()
              const tasks = (this.ompWait?.tasksOf(sessionId) ?? []).map((task) => {
                if (!task.entryId) return task
                const entryId = findToolEntryId(ctx, task.id)
                return entryId && entryId !== task.entryId ? { ...task, entryId } : task
              })
              effects.push(
                { kind: 'tasks', tasks },
                {
                  kind: 'backgroundRunning',
                  running: this.ompWait?.runningOf(sessionId) === true,
                  listed: false,
                },
              )
            }
            effects.push({ kind: 'waitingBackground', waiting })
            target.apply({ patches: [], effects })
          },
        })
      : null
    if (this.ompWait) {
      const wait = this.ompWait
      void this.connection.closed.then(() => wait.stop())
    }
    this.kimiGoal?.stop()
    this.kimiGoal = createKimiGoalTracker(
      this.hooks,
      (id) => this.targets.get(id),
      this.connection.closed,
    )
    return result
  }

  /**
   * Opens one of agy's sub-agents in the process of the session that started it, with the servers
   * and folder of the session it all runs under, and the same tools allowed without asking.
   */
  private async loadSubagent(childId: string, parentId: string, quiet: boolean): Promise<void> {
    let root = parentId
    while (!this.agyOpened.has(root) && this.subagentParents.has(root)) {
      root = this.subagentParents.get(root)!
    }
    const opened = this.agyOpened.get(root)
    if (!opened) throw new Error(`${parentId} was not opened here`)
    this.subagentParents.set(childId, parentId)
    const allowed = this.autoAllowed.get(root)
    if (allowed) this.autoAllowed.set(childId, allowed)
    // The replay comes before the answer, and what agy sends after it is new.
    if (quiet) this.muted.add(childId)
    try {
      await this.call(() =>
        this.connection.agent.request(methods.agent.session.load, {
          sessionId: childId,
          cwd: opened.cwd,
          mcpServers: mcpServers(opened.options.mcpServers),
          _meta: { [PARENT_SESSION_META]: parentId },
        }),
      )
      this.loadedSubagents.add(childId)
    } finally {
      this.finishAgySuggestion(childId, this.targets.get(childId), 'replay')
      this.muted.delete(childId)
    }
  }

  /**
   * 按需在父会话的同一底层 agy 进程内加载子代理（供未移除的 Swarm Worker 直连私信复用父进程）。
   * 若已在当前父进程加载过则直接幂等返回。
   */
  async ensureSubagentLoaded(childId: string, parentId: string, quiet = true): Promise<void> {
    if (!this.agy) return
    if (this.loadedSubagents.has(childId) && this.subagentParents.get(childId) === parentId) {
      return
    }
    await this.loadSubagent(childId, parentId, quiet)
    this.subagents?.markLoaded(childId, parentId)
  }

  private meta(options: SessionOptions): Record<string, unknown> | undefined {
    return sessionMeta(this.hooks.agentId, options)
  }

  /** Resolved `app_data_dir` for a session (or its root parent for agy sub-agents), if non-default. */
  private agyAppDataDirOf(sessionId: string): string | undefined {
    return this.agyAppDataDirs.get(this.agyRootOf(sessionId))
  }

  /**
   * Resolves which `app_data_dir` owns an existing agy session and returns router `_meta` for
   * non-default stores (such as `'antigravity'` for imported IDE sessions). Never called for
   * `session/new`, which must stay in the default `'antigravity-cli'` store.
   */
  private async agySessionArgsMeta(
    sessionId: string,
    useCached = false,
  ): Promise<Record<string, unknown> | undefined> {
    if (!this.agy) return undefined
    let dir: string | null | undefined = useCached ? this.agyAppDataDirs.get(sessionId) : undefined
    if (dir === undefined) {
      try {
        dir = this.hooks.agyAppDataDir
          ? await this.hooks.agyAppDataDir(sessionId)
          : await resolveAgyAppDataDir(sessionId, this.hooks.home)
      } catch (error) {
        this.hooks.log(
          'warn',
          `Could not resolve agy app_data_dir for ${sessionId}: ${(error as Error).message}`,
        )
        dir = null
      }
      if (dir === null) {
        dir = this.agyListedAppDataDirs.get(sessionId) ?? null
      }
      if (dir !== null && isSafeAgyAppDataDir(dir)) this.agyAppDataDirs.set(sessionId, dir)
      else this.agyAppDataDirs.delete(sessionId)
    }
    if (
      !this.agyAppDataDirRouting ||
      !dir ||
      dir === DEFAULT_AGY_APP_DATA_DIR ||
      !isSafeAgyAppDataDir(dir)
    ) {
      return undefined
    }
    return { [SESSION_ARGS_META]: { [AGY_APP_DATA_DIR_FLAG]: dir } }
  }

  private mergeMeta(
    ...parts: readonly (Record<string, unknown> | undefined)[]
  ): Record<string, unknown> | undefined {
    let out: Record<string, unknown> | undefined
    for (const part of parts) {
      if (!part) continue
      out = out ? { ...out, ...part } : { ...part }
    }
    return out && Object.keys(out).length > 0 ? out : undefined
  }

  private extraDirectories(
    options: SessionOptions,
  ): { additionalDirectories: string[] } | Record<string, never> {
    if (!this.supportsAdditionalDirectories || !options.additionalDirectories?.length) return {}
    return { additionalDirectories: [...options.additionalDirectories] }
  }

  async newSession(cwd: string, options: SessionOptions = {}): Promise<OpenedSession> {
    this.refuseDriverProvider(options)
    const started = this.meta(options)
    const grokMeta =
      this.grok && options.fullAccess === true && !options.hidden
        ? { [GROK_DEFAULT_YOLO_META]: true }
        : undefined
    const meta = this.mergeMeta(
      started,
      this.appendsSystemPrompt && options.systemPromptAppend
        ? systemPromptMeta(options.systemPromptAppend)
        : undefined,
      grokMeta,
    )
    const open = (flagged: boolean) => {
      const sent = flagged ? { ...meta, [SESSION_FLAG_META]: true } : meta
      return this.withCursorWorkspaceTrust(cwd, options, () =>
        this.withCrowMcpDiagnostic(() =>
          this.call(() =>
            this.connection.agent.request(methods.agent.session.new, {
              cwd,
              ...this.extraDirectories(options),
              mcpServers: mcpServers(options.mcpServers),
              ...(sent ? { _meta: sent } : {}),
            }),
          ),
        ),
      )
    }
    let full = this.fullAccess && options.fullAccess === true && !options.hidden
    const noPersist = this.codebuddyNoPersist && options.hidden !== undefined
    const skillScan = this.agy ? this.ensureAgySkills(cwd) : null
    let response: Awaited<ReturnType<typeof open>>
    try {
      response = await open(full || noPersist)
    } catch (error) {
      if (!full) throw error
      // Opened without the flag, the session enters full access by a restart as its mode is set.
      this.hooks.log('warn', `agy did not start with full access: ${(error as Error).message}`)
      full = false
      response = await open(false)
    }
    if (
      this.hooks.agentId &&
      harnessOf(this.hooks.agentId) === 'deveco' &&
      devecoSignedOut(response.configOptions)
    ) {
      throw new AgentRequestError('auth_required', t('deveco.auth.required'), AUTH_REQUIRED)
    }
    this.readPlan(response._meta)
    this.recordSessionProcess(response.sessionId, response._meta)
    this.allowWithoutAsking(response.sessionId, options)
    if (options.hidden) {
      this.hiddenCwds.set(response.sessionId, cwd)
      if (!this.hiddenSessions) this.unprompted.add(response.sessionId)
      if (this.agy) {
        this.agyHidden.add(response.sessionId)
        await this.finishAgySkillScan(response.sessionId, cwd, skillScan)
      }
    } else {
      await this.openedAgy(response.sessionId, cwd, options, skillScan)
      this.agyMetrics?.onNewSession(response.sessionId)
    }
    const hasNativeModelOption = this.hasNativeModelOption(response.configOptions)
    const ensuredConfig = await this.ensureAgyModelForSession(
      response.sessionId,
      this.config(response.configOptions, response.modes, response._meta),
      {
        applyRemote: options.hidden !== 'options' && options.hidden !== 'limits',
        requireModelOption: !options.hidden,
      },
    )
    const openedConfig = this.opened(response.sessionId, cwd, options, ensuredConfig, full)
    const config = await this.openedProviderModel(
      response.sessionId,
      await this.openedHermes(
        response.sessionId,
        await this.openedOmp(
          response.sessionId,
          cwd,
          await this.openedGrok(response.sessionId, openedConfig, options),
          options,
        ),
        hasNativeModelOption,
        options,
      ),
      options,
    )
    this.noteCodebuddyUnsyncedModel(response.sessionId, config, options)
    return {
      sessionId: response.sessionId,
      config,
    }
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
  ): Promise<SessionSetup> {
    this.refuseDriverProvider(options)
    const grokMeta =
      this.grok && options.fullAccess === true && !options.hidden
        ? { [GROK_DEFAULT_YOLO_META]: true }
        : undefined
    const meta = this.mergeMeta(
      this.meta(options),
      await this.agySessionArgsMeta(sessionId),
      grokMeta,
    )
    // The replay shows its sub-agents again, below; drop stale background commands from any prior run.
    this.clearSessionCommands(sessionId)
    this.subagents?.forget(sessionId)
    this.agySwarm?.forget(sessionId)
    this.clearLoadedSubagentsOf(sessionId)
    if (this.agy) this.agyReplayCompaction.reset(sessionId)
    if (this.agy && options.afterCleanIdleRelease === true) {
      this.agyRestart.armCleanResume(sessionId)
    }
    const sendLoad = (flagged: boolean) => {
      const sent = flagged ? { ...meta, [SESSION_FLAG_META]: true } : meta
      return this.withCursorWorkspaceTrust(cwd, options, () =>
        this.withCrowMcpDiagnostic(() =>
          this.call(() =>
            this.connection.agent.request(methods.agent.session.load, {
              sessionId,
              cwd,
              ...this.extraDirectories(options),
              mcpServers: mcpServers(options.mcpServers),
              ...(sent ? { _meta: sent } : {}),
            }),
          ),
        ),
      )
    }
    let full = this.fullAccess && options.fullAccess === true && !options.hidden
    const hadSkillCwd = this.agySkillCwds.has(sessionId)
    if (this.agy) this.agySkillCwds.set(sessionId, cwd)
    this.rememberAgyMcpServers(sessionId, options)
    const skillScan = this.agy ? this.ensureAgySkills(cwd) : null
    let response: Awaited<ReturnType<typeof sendLoad>>
    let modelFallback: SessionSetup['modelFallback']
    try {
      response = await sendLoad(full).catch(async (error: unknown) => {
        if (
          !full ||
          options.signal?.aborted ||
          (error instanceof AgentRequestError && error.kind === 'auth_required')
        ) {
          throw error
        }
        this.hooks.log('warn', `agy did not load with full access: ${(error as Error).message}`)
        full = false
        return await sendLoad(false)
      })
    } catch (error) {
      this.clearAgyCleanResume(sessionId)
      const missingModel = this.omp ? parseOmpModelRestoreError(error) : null
      if (!missingModel) {
        if (!hadSkillCwd) this.agySkillCwds.delete(sessionId)
        throw error
      }
      const recovered = await this.recoverOmpModelRestore(
        'load',
        sessionId,
        cwd,
        options,
        missingModel,
        () => sendLoad(false),
      )
      if (!recovered) {
        if (!hadSkillCwd) this.agySkillCwds.delete(sessionId)
        throw error
      }
      if (recovered.detached) return recovered.setup
      response = recovered.response
      modelFallback = recovered.modelFallback
    } finally {
      this.finishAgySuggestion(sessionId, this.targets.get(sessionId), 'replay')
      if (this.agy) this.agyReplayCompaction.finish(sessionId, () => this.showCompaction(sessionId))
    }
    this.readPlan(response._meta)
    this.recordSessionProcess(sessionId, response._meta)
    this.allowWithoutAsking(sessionId, options)
    await this.openedAgy(sessionId, cwd, options, skillScan)
    this.agyMetrics?.onExistingSession(sessionId)
    await this.agySwarm?.refresh(sessionId)
    await this.subagents?.replay(sessionId)
    if (this.agySwarm?.snapshotOf(sessionId)) {
      await this.agySwarm.refresh(sessionId)
    }
    const hasNativeModelOption = this.hasNativeModelOption(response.configOptions)
    const ensuredConfig = await this.ensureAgyModelForSession(
      sessionId,
      this.config(response.configOptions, response.modes, response._meta),
      { applyRemote: options.hidden !== 'options' && options.hidden !== 'limits' },
    )
    const openedConfig = this.opened(sessionId, cwd, options, ensuredConfig, full)
    const config = await this.openedProviderModel(
      sessionId,
      await this.openedHermes(
        sessionId,
        await this.openedOmp(
          sessionId,
          cwd,
          await this.openedGrok(sessionId, openedConfig, options),
          options,
        ),
        hasNativeModelOption,
        options,
      ),
      options,
    )
    this.noteCodebuddyUnsyncedModel(sessionId, config, options)
    return {
      config,
      ...(modelFallback ? { modelFallback } : {}),
    }
  }

  /**
   * 在独立临时子进程中单条回放已结束的历史子代理（不附带父会话路由标记、不递归回放子孙），
   * 避免为了查看历史记录而把老子代理灌入父会话常驻的 agy 进程。
   */
  async loadStandaloneSubagent(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
  ): Promise<SessionSetup> {
    const meta = this.mergeMeta(this.meta(options), await this.agySessionArgsMeta(sessionId))
    if (this.agy) this.agyReplayCompaction.reset(sessionId)
    let response
    try {
      response = await this.call(() =>
        this.connection.agent.request(methods.agent.session.load, {
          sessionId,
          cwd,
          ...this.extraDirectories(options),
          mcpServers: mcpServers(options.mcpServers),
          ...(meta ? { _meta: meta } : {}),
        }),
      )
    } finally {
      this.finishAgySuggestion(sessionId, this.targets.get(sessionId), 'replay')
      if (this.agy) this.agyReplayCompaction.finish(sessionId, () => this.showCompaction(sessionId))
    }
    const hasNativeModelOption = this.hasNativeModelOption(response.configOptions)
    return {
      config: await this.openedHermes(
        sessionId,
        this.config(response.configOptions, response.modes, response._meta),
        hasNativeModelOption,
        options,
      ),
    }
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
  ): Promise<SessionSetup> {
    this.refuseDriverProvider(options)
    const grokMeta =
      this.grok && options.fullAccess === true && !options.hidden
        ? { [GROK_DEFAULT_YOLO_META]: true }
        : undefined
    const meta = this.mergeMeta(
      this.meta(options),
      await this.agySessionArgsMeta(sessionId),
      grokMeta,
    )
    const open = (flagged: boolean) => {
      const sent = flagged ? { ...meta, [SESSION_FLAG_META]: true } : meta
      return this.withCursorWorkspaceTrust(cwd, options, () =>
        this.withCrowMcpDiagnostic(() =>
          this.call(() =>
            this.connection.agent.request(methods.agent.session.resume, {
              sessionId,
              cwd,
              ...this.extraDirectories(options),
              mcpServers: mcpServers(options.mcpServers),
              ...(sent ? { _meta: sent } : {}),
            }),
          ),
        ),
      )
    }
    let full = this.fullAccess && options.fullAccess === true && !options.hidden
    if (this.agy) this.agyReplayCompaction.reset(sessionId)
    if (this.agy && options.afterCleanIdleRelease === true) {
      this.agyRestart.armCleanResume(sessionId)
    }
    const hadSkillCwd = this.agySkillCwds.has(sessionId)
    if (this.agy) this.agySkillCwds.set(sessionId, cwd)
    this.rememberAgyMcpServers(sessionId, options)
    const skillScan = this.agy ? this.ensureAgySkills(cwd) : null
    let response: Awaited<ReturnType<typeof open>>
    let modelFallback: SessionSetup['modelFallback']
    try {
      response = await open(full)
    } catch (error) {
      if (!full || (this.agy && isAgySessionLoadFallbackError(error))) {
        this.clearAgyCleanResume(sessionId)
        const missingModel = this.omp ? parseOmpModelRestoreError(error) : null
        if (!missingModel) {
          if (!hadSkillCwd) this.agySkillCwds.delete(sessionId)
          throw error
        }
        const recovered = await this.recoverOmpModelRestore(
          'resume',
          sessionId,
          cwd,
          options,
          missingModel,
          () => open(false),
        )
        if (!recovered) {
          if (!hadSkillCwd) this.agySkillCwds.delete(sessionId)
          throw error
        }
        if (recovered.detached) return recovered.setup
        response = recovered.response
        modelFallback = recovered.modelFallback
      } else {
        // 带完全访问参数恢复失败时回退为普通恢复，由后续模式切换逻辑再处理。
        this.hooks.log('warn', `agy did not resume with full access: ${(error as Error).message}`)
        full = false
        try {
          response = await open(false)
        } catch (fallbackError) {
          this.clearAgyCleanResume(sessionId)
          const missingModel = this.omp ? parseOmpModelRestoreError(fallbackError) : null
          if (!missingModel) {
            if (!hadSkillCwd) this.agySkillCwds.delete(sessionId)
            throw fallbackError
          }
          const recovered = await this.recoverOmpModelRestore(
            'resume',
            sessionId,
            cwd,
            options,
            missingModel,
            () => open(false),
          )
          if (!recovered) {
            if (!hadSkillCwd) this.agySkillCwds.delete(sessionId)
            throw fallbackError
          }
          if (recovered.detached) return recovered.setup
          response = recovered.response
          modelFallback = recovered.modelFallback
        }
      }
    }
    this.readPlan(response._meta)
    this.recordSessionProcess(sessionId, response._meta)
    this.allowWithoutAsking(sessionId, options)
    await this.openedAgy(sessionId, cwd, options, skillScan)
    this.agyMetrics?.onExistingSession(sessionId)
    // Its process started again, without the sub-agents or background commands it ran.
    this.clearSessionCommands(sessionId)
    this.clearLoadedSubagentsOf(sessionId)
    await this.subagents?.reconcileRestarted(sessionId)
    void this.agySwarm?.refresh(sessionId)
    const previousAccess = this.agy ? this.agyAccess.get(sessionId) : undefined
    const hasNativeModelOption = this.hasNativeModelOption(response.configOptions)
    const resumedConfig = this.config(response.configOptions, response.modes, response._meta)
    const preserved = previousAccess
      ? mergePreservedConfig(
          previousAccess.rawMode !== null
            ? withModeValue(previousAccess.config, previousAccess.rawMode)
            : previousAccess.config,
          resumedConfig,
        )
      : resumedConfig
    const ensuredConfig = await this.ensureAgyModelForSession(sessionId, preserved, {
      applyRemote: options.hidden !== 'options' && options.hidden !== 'limits',
      preferredModel: previousAccess ? agyModelOptionOf(previousAccess.config)?.value : undefined,
    })
    const openedConfig = this.opened(sessionId, cwd, options, ensuredConfig, full)
    const config = await this.openedProviderModel(
      sessionId,
      await this.openedHermes(
        sessionId,
        await this.openedOmp(
          sessionId,
          cwd,
          await this.openedGrok(sessionId, openedConfig, options),
          options,
        ),
        hasNativeModelOption,
        options,
      ),
      options,
    )
    this.noteCodebuddyUnsyncedModel(sessionId, config, options)
    return {
      config,
      ...(modelFallback ? { modelFallback } : {}),
    }
  }

  /** Records the cwd and MCP servers for each agy session and discovers disk skills for tagging. */
  private async openedAgy(
    sessionId: string,
    cwd: string,
    options: SessionOptions,
    skillScan: Promise<ReadonlySet<string> | undefined> | null = null,
  ): Promise<void> {
    if (!this.agy) return
    this.agyRestart.clearReattach(sessionId)
    this.agyOpened.set(sessionId, { cwd, options })
    this.agySkillCwds.set(sessionId, cwd)
    await this.finishAgySkillScan(sessionId, cwd, skillScan)
  }

  private agySkillCwdOf(sessionId: string): string | undefined {
    let id: string | undefined = sessionId
    const seen = new Set<string>()
    while (id && !seen.has(id)) {
      seen.add(id)
      const cwd =
        this.agyOpened.get(id)?.cwd ?? this.hiddenCwds.get(id) ?? this.agySkillCwds.get(id)
      if (cwd !== undefined) return cwd
      id = this.subagentParents.get(id)
    }
    return undefined
  }

  private agySkillsForCwd(cwd: string): ReadonlySet<string> | undefined {
    return this.agySkillNames.get(cwd)?.names
  }

  private refreshAgySkillsIfStale(cwd: string): void {
    if (!this.agy || this.isClosed) return
    const cached = this.agySkillNames.get(cwd)
    if (cached && Date.now() - cached.scannedAt < AGY_SKILL_SCAN_TTL_MS) return
    void this.ensureAgySkills(cwd)
  }

  private retagAgyCommands(cwd: string, names: ReadonlySet<string>, onlyRoot?: string): void {
    if (this.isClosed) return
    for (const [id, entry] of this.agyRawCommands) {
      if (entry.commands.length === 0) continue
      if (entry.skills === undefined && names.size === 0) continue
      if (sameStringSet(entry.skills, names)) continue
      if (onlyRoot !== undefined && this.agyRootOf(id) !== onlyRoot) continue
      if (this.agySkillCwdOf(id) !== cwd) continue
      const target = this.targets.get(id)
      if (!target) continue
      entry.skills = names
      target.apply({
        patches: [
          {
            op: 'session.update',
            changes: { commands: mapCommands(entry.commands, names, this.hooks.stackableCommands) },
          },
        ],
        effects: [],
      })
    }
  }

  private ensureAgySkills(cwd: string): Promise<ReadonlySet<string> | undefined> {
    if (!this.agy || this.isClosed) return Promise.resolve(undefined)
    const cached = this.agySkillNames.get(cwd)
    if (cached && Date.now() - cached.scannedAt < AGY_SKILL_SCAN_TTL_MS) {
      this.agySkillNames.delete(cwd)
      this.agySkillNames.set(cwd, cached)
      return Promise.resolve(cached.names)
    }
    const existing = this.agySkillScans.get(cwd)
    if (existing) return existing
    const home = this.agyHomeDir() ?? os.homedir()
    const scan = scanAgySkillsOnDisk(cwd, home, this.hooks.agyGeminiDir)
      .then((entries) => {
        if (this.isClosed) return undefined
        const names = agySkillCommandNames(entries)
        this.agySkillNames.delete(cwd)
        this.agySkillNames.set(cwd, { names, scannedAt: Date.now() })
        while (this.agySkillNames.size > 64) {
          this.agySkillNames.delete(this.agySkillNames.keys().next().value!)
        }
        this.retagAgyCommands(cwd, names)
        return names
      })
      .catch(() => this.agySkillNames.get(cwd)?.names)
      .finally(() => {
        if (this.agySkillScans.get(cwd) === scan) this.agySkillScans.delete(cwd)
      })
    this.agySkillScans.set(cwd, scan)
    return scan
  }

  private async finishAgySkillScan(
    sessionId: string,
    cwd: string,
    skillScan: Promise<ReadonlySet<string> | undefined> | null,
  ): Promise<void> {
    if (!this.agy || this.isClosed) return
    const pending = skillScan ?? this.ensureAgySkills(cwd)
    let timer: ReturnType<typeof setTimeout> | null = null
    const names = await Promise.race([
      pending,
      new Promise<ReadonlySet<string> | undefined>((resolve) => {
        timer = setTimeout(() => resolve(this.agySkillsForCwd(cwd)), AGY_SKILL_AWAIT_MS)
        timer.unref?.()
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer)
    })
    if (names) this.retagAgyCommands(cwd, names, sessionId)
  }

  /** 构造 Antigravity 旧版 CLI 不支持原生 `session/fork` 的降级提示错误。 */
  private agyForkUnsupportedError(): AgentRequestError {
    const agent = this.hooks.name ?? t('agent.theAgent')
    const message = this.version
      ? t('session.cannotForkAgyVersion', {
          agent,
          version: this.version,
          minVersion: AGY_FORK_MIN_VERSION,
        })
      : t('session.cannotForkAgyUpgrade', {
          agent,
          minVersion: AGY_FORK_MIN_VERSION,
        })
    return new AgentRequestError('agent_error', message)
  }

  private agyForkSubagentUnsupportedError(error: unknown): ForkSubagentUnsupportedError {
    const agent = this.hooks.name ?? t('agent.theAgent')
    const candidate = error as { code?: unknown; data?: unknown } | null | undefined
    const code = typeof candidate?.code === 'number' ? candidate.code : null
    return new ForkSubagentUnsupportedError(
      t('session.cannotForkAgySubagent', { agent }),
      code,
      candidate?.data,
    )
  }

  private agyRewindSubagentUnsupportedError(error: unknown): RewindUnsupportedError {
    const agent = this.hooks.name ?? t('agent.theAgent')
    const candidate = error as { code?: unknown; data?: unknown } | null | undefined
    const code = typeof candidate?.code === 'number' ? candidate.code : null
    return new RewindUnsupportedError(
      t('rewind.agySubagentUnsupported', { agent }),
      'subagent',
      code,
      candidate?.data,
    )
  }

  private async canAgyForkRewind(sessionId: string): Promise<boolean> {
    if (this.subagents) {
      return !(await this.subagents.hasStoredChildren(sessionId))
    }
    for (const parentId of this.subagentParents.values()) {
      if (parentId === sessionId) return false
    }
    const store =
      this.hooks.agyStore ??
      agyStore(
        this.hooks.agyGeminiDir
          ? agyStoreFileInGeminiDir(this.hooks.agyGeminiDir)
          : agyStoreFile(this.hooks.home),
        (parentId) => {
          const dir = this.agyAppDataDirOf(parentId)
          if (!dir) return undefined
          return this.hooks.agyGeminiDir
            ? agyStoreFileInGeminiDir(this.hooks.agyGeminiDir, dir)
            : agyStoreFile(this.hooks.home, dir)
        },
      )
    try {
      const rows = await store([sessionId])
      return rows.length === 0
    } catch {
      return true
    }
  }

  /**
   * `session/fork`, from ACP's unstable schema: a new session that starts from this one, up to
   * `point` for an agent with `forkAtMessage`.
   */
  async forkSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
    point?: ForkPoint,
  ): Promise<OpenedSession> {
    this.refuseDriverProvider(options)
    const agyStoreMeta = this.agy ? await this.agySessionArgsMeta(sessionId, true) : undefined
    const agyStoreDir = this.agy ? (this.agyAppDataDirs.get(sessionId) ?? null) : null
    if (this.agy && options.hidden) {
      if (!this.hiddenSessions) {
        throw new SideQuestionUnsupported('Antigravity hidden sessions require agy 1.5.19 or later')
      }
      if (agyStoreDir !== null && agyStoreDir !== DEFAULT_AGY_APP_DATA_DIR) {
        // 非默认 app_data_dir（如 IDE 导入会话）不在 `agy conversations clean` 清理范围内，
        // 交由上层退回默认目录的隐藏会话摘要副本，避免在 IDE 历史中留下痕迹。
        throw new SideQuestionUnsupported(
          'Antigravity hidden forks are only cleaned in the default antigravity-cli store',
        )
      }
    }
    const grokMeta =
      this.grok && options.fullAccess === true && !options.hidden
        ? { [GROK_DEFAULT_YOLO_META]: true }
        : undefined
    const meta = this.mergeMeta(this.meta(options), agyStoreMeta, grokMeta)
    const forkMeta = point ? { ...meta, ...forkPointMeta(point) } : meta
    const open = (flagged: boolean) => {
      const sent = flagged ? { ...(forkMeta ?? {}), [SESSION_FLAG_META]: true } : forkMeta
      return this.withCursorWorkspaceTrust(cwd, options, () =>
        this.withCrowMcpDiagnostic(() =>
          this.call(() =>
            this.connection.agent.request(methods.agent.session.fork, {
              sessionId,
              cwd,
              ...this.extraDirectories(options),
              mcpServers: mcpServers(options.mcpServers),
              ...(sent ? { _meta: sent } : {}),
            }),
          ),
        ),
      )
    }
    let full = this.fullAccess && options.fullAccess === true && !options.hidden
    const skillScan = this.agy ? this.ensureAgySkills(cwd) : null
    let response: Awaited<ReturnType<typeof open>>
    try {
      response = await open(full)
    } catch (error) {
      if (this.agy && isAgyForkSubagentUnsupportedError(error)) {
        if (options.hidden) {
          throw new SideQuestionUnsupported(
            'Antigravity does not support forking conversations that have invoked subagents',
          )
        }
        throw this.agyForkSubagentUnsupportedError(error)
      }
      if (this.agy && isAgyForkUnsupportedError(error)) {
        throw this.agyForkUnsupportedError()
      }
      if (this.agy && point && isAgyForkInvalidPointError(error)) {
        throw error
      }
      if (!full) throw error
      // 带完全访问参数分支失败时回退为普通分支，由后续模式恢复流程接手处理。
      this.hooks.log('warn', `agy did not fork with full access: ${(error as Error).message}`)
      full = false
      try {
        response = await open(false)
      } catch (retryError) {
        if (this.agy && isAgyForkSubagentUnsupportedError(retryError)) {
          if (options.hidden) {
            throw new SideQuestionUnsupported(
              'Antigravity does not support forking conversations that have invoked subagents',
            )
          }
          throw this.agyForkSubagentUnsupportedError(retryError)
        }
        if (this.agy && isAgyForkUnsupportedError(retryError)) {
          throw this.agyForkUnsupportedError()
        }
        throw retryError
      }
    }
    this.readPlan(response._meta)
    this.recordSessionProcess(response.sessionId, response._meta)
    this.allowWithoutAsking(response.sessionId, options)
    if (options.hidden) this.hiddenCwds.set(response.sessionId, cwd)
    if (this.agy) {
      if (options.hidden) {
        this.agyHidden.add(response.sessionId)
        this.agyDirtyHidden.add(response.sessionId)
        await this.finishAgySkillScan(response.sessionId, cwd, skillScan)
      } else {
        if (agyStoreDir !== null) this.agyAppDataDirs.set(response.sessionId, agyStoreDir)
        await this.openedAgy(response.sessionId, cwd, options, skillScan)
        this.agyMetrics?.onExistingSession(response.sessionId)
      }
    }
    const sourceModel = this.agy
      ? agyModelOptionOf(this.agyKnownConfig(sessionId))?.value
      : undefined
    const hasNativeModelOption = this.hasNativeModelOption(response.configOptions)
    let baseConfig = await this.ensureAgyModelForSession(
      response.sessionId,
      this.config(response.configOptions, response.modes, response._meta),
      {
        applyRemote: options.hidden !== 'options' && options.hidden !== 'limits',
        preferredModel: sourceModel,
      },
    )
    if (this.agy && !options.hidden && currentMode(baseConfig) === null) {
      // 若上游 `session/fork` 省略了 mode 选项，沿用源会话的 mode 结构（默认回落到 default），
      // 确保分支会话仍能组装完整的托管审批模式菜单。
      const sourceMode = this.agyAccess
        .get(sessionId)
        ?.config.find((option) => option.id === MODE_OPTION && option.type === 'select')
      if (sourceMode) {
        baseConfig = [...baseConfig, { ...sourceMode, value: HELD_MODE, pending: undefined }]
      }
    }
    const forkedConfig =
      this.agy && !options.hidden
        ? this.opened(response.sessionId, cwd, options, baseConfig, full)
        : baseConfig
    const config = await this.openedProviderModel(
      response.sessionId,
      await this.openedHermes(
        response.sessionId,
        await this.openedOmp(
          response.sessionId,
          cwd,
          await this.openedGrok(response.sessionId, forkedConfig, options),
          options,
        ),
        hasNativeModelOption,
        options,
      ),
      options,
    )
    this.noteCodebuddyUnsyncedModel(response.sessionId, config, options)
    return {
      sessionId: response.sessionId,
      config,
    }
  }

  /**
   * Rewinds an Antigravity session before `point` by resetting to an empty session on the first
   * prompt or calling native turn-level `session/fork` anchored at the previous assistant reply.
   */
  private async rewindAgySession(
    sessionId: string,
    cwd: string,
    point: RewindPoint,
  ): Promise<RewoundSession> {
    if (point.isFirst) return { sessionId: '' }
    const target = point.previousForkPoint
    if (!target) throw new RewindPointMissingError(t('rewind.noPoint'))
    let forked: OpenedSession
    try {
      forked = await this.forkSession(sessionId, cwd, {}, target)
    } catch (error) {
      if (
        error instanceof ForkSubagentUnsupportedError ||
        isAgyForkSubagentUnsupportedError(error)
      ) {
        throw this.agyRewindSubagentUnsupportedError(error)
      }
      if (isAgyForkInvalidPointError(error)) {
        throw new RewindPointMissingError(t('rewind.noPoint'))
      }
      throw error
    }
    const forkedAppDataDir = this.agyAppDataDirs.get(forked.sessionId)
    if (this.canCloseSession) {
      await this.closeSession(forked.sessionId, { waitExit: true }).catch(() => {})
    } else {
      this.forgetSession(forked.sessionId)
    }
    if (forkedAppDataDir !== undefined) {
      this.agyListedAppDataDirs.set(forked.sessionId, forkedAppDataDir)
    }
    return { sessionId: forked.sessionId }
  }

  async closeSession(sessionId: string, options?: { waitExit?: boolean }): Promise<void> {
    try {
      await this.call(() =>
        this.connection.agent.request(methods.agent.session.close, {
          sessionId,
          ...(options?.waitExit ? { _meta: { [WAIT_EXIT_META]: true } } : {}),
        }),
      )
    } finally {
      this.forgetSession(sessionId)
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    try {
      await this.call(() =>
        this.connection.agent.request(methods.agent.session.delete, { sessionId }),
      )
    } finally {
      this.forgetSession(sessionId)
    }
  }

  private forgetSession(sessionId: string): void {
    this.pending.delete(sessionId)
    this.hiddenCwds.delete(sessionId)
    this.prompting.delete(sessionId)
    this.unprompted.delete(sessionId)
    this.muted.delete(sessionId)
    this.autoAllowed.delete(sessionId)
    this.agyAccess.delete(sessionId)
    this.agySessionConfigs.delete(sessionId)
    this.agyPoisonedSessions.delete(sessionId)
    this.grokAccess.delete(sessionId)
    this.ompAccess.delete(sessionId)
    this.legacyModelSessions.delete(sessionId)
    this.sessionModelConfigs.delete(sessionId)
    this.agyPlans.delete(sessionId)
    this.clearAgyPlanTimer(sessionId)
    this.agyBuildModes.delete(sessionId)
    this.agyWindows.delete(sessionId)
    this.codebuddyContext.delete(sessionId)
    this.codebuddyUnsyncedModels.delete(sessionId)
    this.codebuddySyncedModels.delete(sessionId)
    this.configQueues.delete(sessionId)
    this.cancelPendingPrompts(sessionId)
    this.cancelTraces.delete(sessionId)
    this.agyAppDataDirs.delete(sessionId)
    this.agyHidden.delete(sessionId)
    this.agyDirtyHidden.delete(sessionId)
    this.agySessionGrants.delete(sessionId)
    this.stopAgyCommandReconciler(sessionId)
    this.agyCommands.get(sessionId)?.dispose()
    this.agyCommands.delete(sessionId)
    this.sessionProcesses.delete(sessionId)
    if (this.agyUsageGuest && this.agyUsageGuest.pid !== null) {
      const stillAlive = [...this.sessionProcesses.values()].some(
        (proc) => proc.pid === this.agyUsageGuest?.pid,
      )
      if (!stillAlive) this.agyUsageGuest = null
    }
    this.agyPromptUsageCapture.delete(sessionId)
    this.agyBoundProbed.delete(sessionId)
    this.agyOpened.delete(sessionId)
    this.agyMcpServers.delete(sessionId)
    this.agyRawCommands.delete(sessionId)
    this.clearLoadedSubagentsOf(sessionId)
    this.subagentParents.delete(sessionId)
    this.subagents?.forget(sessionId)
    this.agySwarm?.forget(sessionId)
    this.agyMetrics?.forget(sessionId)
    this.acpMetrics?.forget(sessionId)
    this.agyWait?.forget(sessionId)
    this.agyStreamRetry?.forget(sessionId)
    this.ompWait?.forget(sessionId)
    this.kimiGoal?.forget(sessionId)
    this.agySuggestions.delete(sessionId)
    this.agyTurnNotice.delete(sessionId)
    this.agyPendingCompact.delete(sessionId)
    this.agyNotFoundRetry.get(sessionId)?.close()
    this.agyNotFoundRetry.delete(sessionId)
    this.agyRestart.forget(sessionId)
    this.chunkUsage.delete(sessionId)
    this.gooseCalls.delete(sessionId)
  }

  private rememberAgyListedAppDataDirs(appDataDirs: ReadonlyMap<string, string>): void {
    const LIMIT = 1024
    for (const [sessionId, dir] of appDataDirs) {
      if (dir === DEFAULT_AGY_APP_DATA_DIR || !isSafeAgyAppDataDir(dir)) continue
      this.agyListedAppDataDirs.delete(sessionId)
      this.agyListedAppDataDirs.set(sessionId, dir)
      while (this.agyListedAppDataDirs.size > LIMIT) {
        const oldest = this.agyListedAppDataDirs.keys().next().value
        if (oldest === undefined) break
        this.agyListedAppDataDirs.delete(oldest)
      }
    }
  }

  private async listSessionsFromStore(
    appDataDir: string,
    cwd: string | null,
    cursor: string | null,
  ): Promise<{ sessions: ListedSession[]; nextCursor: string | null }> {
    const meta =
      appDataDir !== DEFAULT_AGY_APP_DATA_DIR
        ? { [SESSION_ARGS_META]: { [AGY_APP_DATA_DIR_FLAG]: appDataDir } }
        : undefined
    // Omit `params.cwd` when `cwd === null` to request sessions across all folders.
    const response = await this.call(() =>
      this.connection.agent.request(methods.agent.session.list, {
        ...(cwd ? { cwd } : {}),
        ...(cursor ? { cursor } : {}),
        ...(meta ? { _meta: meta } : {}),
      }),
    )
    const platform = this.hooks.platform ?? (process.platform as Platform)
    return {
      sessions: response.sessions.map((info) => ({
        sessionId: info.sessionId,
        title: info.title ?? null,
        updatedAt: info.updatedAt ?? null,
        cwd: info.cwd ? normalizeLocalPath(info.cwd, platform) : info.cwd,
      })),
      nextCursor: response.nextCursor ?? null,
    }
  }

  async listSessions(
    cwd: string | null,
    cursor: string | null,
  ): Promise<{ sessions: ListedSession[]; nextCursor: string | null }> {
    if (!this.agy || !this.agyAppDataDirRouting) {
      return this.listSessionsFromStore(DEFAULT_AGY_APP_DATA_DIR, cwd, cursor)
    }
    const merged = await listAgySessionsAcrossStores({
      cursor,
      home: this.hooks.home,
      resolveOwner: (sessionId) =>
        this.hooks.agyAppDataDir
          ? this.hooks.agyAppDataDir(sessionId)
          : resolveAgyAppDataDir(sessionId, this.hooks.home),
      fetchStore: (store, storeCursor) => this.listSessionsFromStore(store, cwd, storeCursor),
      onStoreError: (store, error) => {
        this.hooks.log(
          'warn',
          `Failed to list Antigravity sessions from ${store}: ${(error as Error)?.message ?? String(error)}`,
        )
      },
    })
    this.rememberAgyListedAppDataDirs(merged.appDataDirs)
    return { sessions: merged.sessions, nextCursor: merged.nextCursor }
  }

  private beginPendingPrompt(sessionId: string): {
    pending: PendingPrompt
    settled: Promise<'cancelled'>
    finish: () => void
  } {
    let resolveCancelled!: () => void
    let rejectClosed!: (error: unknown) => void
    let resolveDone!: () => void
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve
    })
    const settled = new Promise<'cancelled'>((resolve, reject) => {
      resolveCancelled = () => resolve('cancelled')
      rejectClosed = reject
    })
    // Avoid unhandled rejections if connection close settles after preparation finishes.
    settled.catch(() => {})
    const finish = (): void => {
      resolveDone()
      const group = this.pendingPrompts.get(sessionId)
      if (!group) return
      group.delete(pending)
      if (group.size === 0 && this.pendingPrompts.get(sessionId) === group) {
        this.pendingPrompts.delete(sessionId)
      }
    }
    const pending: PendingPrompt = {
      cancelled: false,
      settled: false,
      waitingConfig: false,
      cancelledWhileWaitingConfig: false,
      cancelTrace: null,
      done,
      cancel: (trace = null) => {
        if (pending.settled) return
        pending.settled = true
        pending.cancelled = true
        pending.cancelledWhileWaitingConfig = pending.waitingConfig
        if (trace) pending.cancelTrace = trace
        finish()
        resolveCancelled()
      },
      reject: (error) => {
        if (pending.settled) return
        pending.settled = true
        finish()
        rejectClosed(error)
      },
    }
    let group = this.pendingPrompts.get(sessionId)
    if (!group) {
      group = new Set()
      this.pendingPrompts.set(sessionId, group)
    }
    group.add(pending)
    return { pending, settled, finish }
  }

  async prompt(sessionId: string, prompt: readonly PromptBlock[]): Promise<PromptResult> {
    // Prompted, it would stay in the agent's history after its removal.
    if (this.unprompted.has(sessionId)) {
      throw new Error(`${this.hooks.name ?? 'The agent'}'s hidden sessions are never prompted`)
    }
    if (this.isClosed) {
      throw new AgentRequestError('closed', 'The agent connection closed')
    }
    if (this.agy && this.agyHidden.has(sessionId)) {
      this.agyDirtyHidden.add(sessionId)
    }
    const { pending, settled, finish } = this.beginPendingPrompt(sessionId)
    const cancelledBeforePrompt = (): PromptResult => {
      finish()
      this.logCancelTiming(
        sessionId,
        {
          stopReason: 'cancelled',
          failed: false,
          pendingSwitch: false,
          ...(pending.cancelledWhileWaitingConfig ? { cancelledWhileWaitingConfig: true } : {}),
        },
        pending.cancelTrace,
      )
      return { stopReason: 'cancelled', tokens: null, models: [] }
    }
    const runPrePrompt = async (): Promise<'ready' | 'cancelled'> => {
      pending.waitingConfig = true
      const configReady = await this.waitForPendingConfig(sessionId, pending, settled)
      if (!configReady || pending.cancelled) return 'cancelled'
      pending.waitingConfig = false
      if (this.isClosed) throw new AgentRequestError('closed', 'The agent connection closed')
      await this.reattachAgyAfterServerRestart(sessionId, () => pending.settled)
      if (pending.cancelled) return 'cancelled'
      if (this.isClosed) throw new AgentRequestError('closed', 'The agent connection closed')
      await this.ensureAgyModelBeforePrompt(sessionId, () => pending.settled)
      if (pending.cancelled) return 'cancelled'
      if (this.isClosed) throw new AgentRequestError('closed', 'The agent connection closed')
      if (this.codebuddy && this.codebuddyUnsyncedModels.has(sessionId)) {
        pending.waitingConfig = true
        const synced = await this.ensureCodebuddyModelBeforePrompt(sessionId, pending, settled)
        if (!synced || pending.cancelled) return 'cancelled'
        pending.waitingConfig = false
      }
      if (this.isClosed) throw new AgentRequestError('closed', 'The agent connection closed')
      await this.agyMetrics?.preparePrompt(sessionId, () => pending.settled)
      if (pending.cancelled) return 'cancelled'
      if (this.isClosed) throw new AgentRequestError('closed', 'The agent connection closed')
      if (this.configQueues.has(sessionId) || this.agyAccess.get(sessionId)?.restarting) {
        pending.waitingConfig = true
        const configReadyAfterMetrics = await this.waitForPendingConfig(sessionId, pending, settled)
        if (!configReadyAfterMetrics || pending.cancelled) return 'cancelled'
        pending.waitingConfig = false
        if (this.isClosed) throw new AgentRequestError('closed', 'The agent connection closed')
        await this.agyMetrics?.preparePrompt(sessionId, () => pending.settled)
        if (pending.cancelled) return 'cancelled'
        if (this.isClosed) throw new AgentRequestError('closed', 'The agent connection closed')
      }
      return 'ready'
    }
    try {
      const prep = runPrePrompt()
      // Avoid unhandled rejections if cancellation or connection close settles before in-flight prep fails.
      prep.catch(() => {})
      const outcome = await Promise.race([prep, settled])
      if (outcome !== 'ready' || pending.cancelled) {
        return cancelledBeforePrompt()
      }
    } catch (error) {
      finish()
      if (pending.cancelled) {
        return cancelledBeforePrompt()
      }
      throw error
    }
    // Hand off synchronously to `this.prompting` and `this.sendPrompt` with no await gap so
    // `cancel()` always sees either `pendingPrompts` or `prompting`.
    finish()
    if (pending.cancelled) {
      return cancelledBeforePrompt()
    }
    if (this.isClosed) {
      throw new AgentRequestError('closed', 'The agent connection closed')
    }
    this.cancelTraces.delete(sessionId)
    const planning = this.agy && plansAgy(this.version) && this.targets.has(sessionId)
    if (planning) {
      const plans = this.agyPlans.get(sessionId)
      this.agyPlans.set(sessionId, { calls: new Map(), written: null, last: plans?.last ?? null })
    }
    if (this.agy) {
      this.agyTurnNotice.delete(sessionId)
      const state = this.agySuggestionOf(sessionId)
      state.systemMessageStripper.beginTurn()
      state.stripper.reset()
      state.messageId = null
      state.pendingMarker = null
      state.hadReplyText = false
      const isCompact = sentCompact(prompt)
      state.isCompact = isCompact
      if (isCompact && compactsAgy(this.version)) this.agyPendingCompact.start(sessionId)
      else this.agyPendingCompact.delete(sessionId)
      if (this.agyAcpUsageSupported && isAgyUsagePrompt(prompt)) {
        this.agyPromptUsageCapture.set(sessionId, [])
      } else {
        this.agyPromptUsageCapture.delete(sessionId)
      }
    }
    const promptToken = Symbol('prompt')
    this.prompting.set(sessionId, promptToken)
    this.agySwarm?.onPromptStart(sessionId)
    const agyRetry = this.agy
      ? new AgyNotFoundRetryState(
          this.hooks.agyNotFoundRetryDelaysMs,
          this.hooks.agyNotFoundMaxRetriesPerTurn,
        )
      : null
    if (agyRetry) this.agyNotFoundRetry.set(sessionId, agyRetry)
    this.agyWait?.onPromptStart(
      sessionId,
      this.targets.get(sessionId)?.context().thread.session.usage?.used ?? null,
    )
    this.agyStreamRetry?.onPromptStart(sessionId)
    this.ompWait?.onPromptStart(sessionId)
    this.chunkUsage.delete(sessionId)
    this.gooseCalls.delete(sessionId)
    this.acpMetrics?.onPromptStart(sessionId)
    let answer: ChainAnswer | null = null
    let markerSuggestion: PromptResult['markerSuggestion']
    let chunked: TokenTotals | null = null
    let called: TokenTotals | null = null
    let failed = false
    let capturedUsageText: string | null = null
    let pendingSwitch = false
    let totalTokens: TokenTotals | null = null
    let totalModels: ModelTokens[] = []
    let nextPrompt: readonly PromptBlock[] = prompt
    const resetForAgyRetry = (): void => {
      this.agyTurnNotice.delete(sessionId)
      const state = this.agySuggestionOf(sessionId)
      state.systemMessageStripper.reset()
      state.stripper.reset()
      state.messageId = null
      state.pendingMarker = null
      this.agyPendingCompact.end(sessionId, 'failed') // What goes out next is another prompt.
    }
    try {
      for (;;) {
        let attempt: ChainAnswer
        try {
          const sent = this.sendPrompt(sessionId, nextPrompt)
          if (this.agy && steersAgy(this.version)) {
            const chain = new PromptChain(sent)
            this.chains.set(sessionId, chain)
            try {
              attempt = await chain.settle()
            } finally {
              if (this.chains.get(sessionId) === chain) this.chains.delete(sessionId)
            }
          } else {
            const response = await sent
            attempt = {
              response,
              tokens: mapTokenTotals(response.usage),
              models: mapModelUsage(response._meta),
            }
          }
          const activeCancel = this.cancelTraces.get(sessionId)
          if (activeCancel && activeCancel.responseAt === null) {
            activeCancel.responseAt = performance.now()
          }
        } catch (attemptError) {
          const activeCancel = this.cancelTraces.get(sessionId)
          if (activeCancel && activeCancel.responseAt === null) {
            activeCancel.responseAt = performance.now()
          }
          const currentPrompt = this.prompting.get(sessionId) === promptToken
          if (
            this.agy &&
            agyRetry &&
            currentPrompt &&
            !this.isClosed &&
            attemptError instanceof Error &&
            isAgyTransientNotFound(attemptError.message)
          ) {
            const delay = agyRetry.nextDelayMs()
            if (delay !== null) {
              this.hooks.log(
                'warn',
                `agy session ${sessionId}: transient 404 (${attemptError.message}), retrying in ${delay}ms`,
              )
              const observedAt = Date.now()
              this.deliverModelRetry(sessionId, {
                kind: 'modelRetry',
                attempt: agyRetry.attempts,
                maxAttempts: agyRetry.maxConsecutive,
                error: sanitizeModelRetryError(attemptError.message),
                nextRetryAt: observedAt + delay,
                observedAt,
              })
              this.agyWait?.onSteered(sessionId)
              const proceed = await agyRetry.wait(delay)
              if (!proceed) {
                if (agyRetry.cancelled) {
                  answer = {
                    response: { stopReason: 'cancelled' },
                    tokens: totalTokens,
                    models: totalModels,
                  }
                  break
                }
                throw attemptError
              }
              if (this.isClosed || this.prompting.get(sessionId) !== promptToken) {
                throw attemptError
              }
              resetForAgyRetry()
              nextPrompt = [{ type: 'text', text: AGY_TRANSIENT_NOT_FOUND_CONTINUE_PROMPT }]
              continue
            }
          }
          throw attemptError
        }
        if (attempt.tokens) totalTokens = addTokenTotals(totalTokens, attempt.tokens)
        if (attempt.models.length > 0) totalModels = addModels(totalModels, attempt.models)
        const resolvedStop = isStopReason(attempt.response.stopReason)
          ? attempt.response.stopReason
          : 'end_turn'
        const currentPrompt = this.prompting.get(sessionId) === promptToken
        const trailingNotice =
          this.agy && currentPrompt ? (this.agyTurnNotice.get(sessionId) ?? null) : null
        if (currentPrompt) this.agyTurnNotice.delete(sessionId)
        if (resolvedStop === 'end_turn' && trailingNotice) {
          if (agyRetry && !this.isClosed && isAgyTransientNotFound(trailingNotice.message)) {
            const delay = agyRetry.nextDelayMs()
            if (delay !== null) {
              this.hooks.log(
                'warn',
                `agy session ${sessionId}: transient 404 (${trailingNotice.message}), retrying in ${delay}ms`,
              )
              const observedAt = Date.now()
              this.deliverModelRetry(sessionId, {
                kind: 'modelRetry',
                attempt: agyRetry.attempts,
                maxAttempts: agyRetry.maxConsecutive,
                error: sanitizeModelRetryError(trailingNotice.message),
                nextRetryAt: observedAt + delay,
                observedAt,
              })
              this.agyWait?.onSteered(sessionId)
              const proceed = await agyRetry.wait(delay)
              if (!proceed) {
                if (agyRetry.cancelled) {
                  answer = {
                    response: { ...attempt.response, stopReason: 'cancelled' },
                    tokens: totalTokens,
                    models: totalModels,
                  }
                  break
                }
                throw new AgentRequestError(
                  'agent_error',
                  trailingNotice.message,
                  null,
                  undefined,
                  trailingNotice.id ?? undefined,
                )
              }
              if (this.isClosed || this.prompting.get(sessionId) !== promptToken) {
                throw new AgentRequestError(
                  'agent_error',
                  trailingNotice.message,
                  null,
                  undefined,
                  trailingNotice.id ?? undefined,
                )
              }
              resetForAgyRetry()
              nextPrompt = [{ type: 'text', text: AGY_TRANSIENT_NOT_FOUND_CONTINUE_PROMPT }]
              continue
            }
          }
          this.finishAgySuggestion(sessionId, this.targets.get(sessionId), 'abort')
          throw new AgentRequestError(
            'agent_error',
            trailingNotice.message,
            null,
            undefined,
            trailingNotice.id ?? undefined,
          )
        }
        answer = { response: attempt.response, tokens: totalTokens, models: totalModels }
        if (currentPrompt) {
          if (resolvedStop === 'end_turn') {
            markerSuggestion = this.finishAgySuggestion(
              sessionId,
              this.targets.get(sessionId),
              'end',
            )
            this.agyPendingCompact.end(sessionId)
          } else {
            this.finishAgySuggestion(sessionId, this.targets.get(sessionId), 'abort')
          }
        }
        break
      }
    } catch (error) {
      failed = true
      if (this.agy && isAgyPoisonedModelError(error)) {
        this.agyPoisonedSessions.add(sessionId)
      }
      if (this.prompting.get(sessionId) === promptToken) {
        this.finishAgySuggestion(sessionId, this.targets.get(sessionId), 'abort')
      }
      throw error
    } finally {
      if (this.prompting.get(sessionId) === promptToken) {
        // The host ends the divider of one that was stopped.
        const end = answer?.response.stopReason ?? (this.cancelTraces.has(sessionId) && 'cancelled')
        if (end === 'cancelled') this.agyPendingCompact.delete(sessionId)
        else this.agyPendingCompact.end(sessionId, 'failed')
        const usageChunks = this.agyPromptUsageCapture.get(sessionId)
        this.agyPromptUsageCapture.delete(sessionId)
        if (usageChunks && usageChunks.length > 0) capturedUsageText = usageChunks.join('')
        this.agyTurnNotice.delete(sessionId)
        this.agyNotFoundRetry.get(sessionId)?.close()
        this.agyNotFoundRetry.delete(sessionId)
        this.clearAgyCleanResume(sessionId)
        this.prompting.delete(sessionId)
        this.agyWait?.onPromptEnd(sessionId)
        this.agyStreamRetry?.onPromptEnd(sessionId)
        const aborted = failed || answer?.response.stopReason === 'cancelled'
        this.ompWait?.onPromptEnd(sessionId, aborted)
        this.kimiGoal?.onPromptEnd(sessionId)
        chunked = this.chunkUsage.get(sessionId) ?? null
        this.chunkUsage.delete(sessionId)
        called = this.gooseCalls.get(sessionId)?.tokens ?? null
        this.gooseCalls.delete(sessionId)
        this.carryCommands(sessionId, aborted)
        this.subagents?.turnEnded(sessionId)
        this.agySwarm?.onPromptEnd(sessionId)
        // 同步占位后异步执行挂起的完全访问切换，避免重启进程阻塞 prompt() 退出与 cancel 收敛。
        pendingSwitch = this.triggerSwitchPending(sessionId, { aborted })
        if (failed) {
          this.acpMetrics?.onPromptEnd(sessionId, 'error', null)
          this.logCancelTiming(sessionId, {
            stopReason: null,
            failed: true,
            pendingSwitch,
          })
        }
      }
    }
    const { response, tokens, models } = answer!
    const result: PromptResult = {
      stopReason: isStopReason(response.stopReason) ? response.stopReason : 'end_turn',
      // What the response reports wins, so a call is never counted from both; goose's response
      // holds only its latest call, so the sum of its calls wins there.
      tokens: (this.goose ? called : null) ?? tokens ?? (models.length === 0 ? chunked : null),
      models,
      ...(markerSuggestion ? { markerSuggestion } : {}),
    }
    this.agyMetrics?.onPromptEnd(sessionId, result.stopReason)
    this.acpMetrics?.onPromptEnd(sessionId, result.stopReason, result.tokens)
    if (planning && result.stopReason === 'end_turn') await this.showPlan(sessionId)
    if (this.agy && result.stopReason === 'end_turn' && capturedUsageText) {
      const observedAt = Date.now()
      const parsed = parseAntigravityAcpUsage(capturedUsageText, observedAt)
      if (parsed) {
        if (parsed.usage.balances.length > 0) {
          this.hooks.balances?.(parsed.usage.balances)
        }
        if (parsed.usage.limits.length > 0) {
          this.hooks.limitsObserved?.(parsed.usage.limits, observedAt)
        } else if (parsed.adminManaged) {
          this.hooks.limitsAdminManaged?.(observedAt)
        }
        const target = this.targets.get(sessionId)
        if (parsed.context && target) {
          target.apply(
            this.withAccess(
              sessionId,
              this.map(
                sessionId,
                {
                  sessionUpdate: 'usage_update',
                  used: parsed.context.used,
                  size: parsed.context.size,
                },
                target.context(),
              ),
            ),
          )
        }
      }
    }
    this.logCancelTiming(sessionId, {
      stopReason: result.stopReason,
      failed: false,
      pendingSwitch,
    })
    return result
  }

  private sendPrompt(sessionId: string, prompt: readonly PromptBlock[]): Promise<PromptResponse> {
    return this.call(() =>
      this.connection.agent.request(methods.agent.session.prompt, {
        sessionId,
        prompt: contentBlocks(prompt, this.agy),
      }),
    )
  }

  /**
   * Follows agy's commands in a session, and shows those that outlived their turn on its board
   * while they run on. Once the last ends, a full access switch that waited for it is made.
   */
  private noteCommand(sessionId: string, update: SessionUpdate, target: SessionTarget): void {
    if (!this.agy) return
    if (
      update.sessionUpdate === 'session_message' ||
      update.sessionUpdate === 'session_message_chunk'
    ) {
      if (target.context().replaying) return
      const commands = this.agyCommands.get(sessionId)
      if (!commands) return
      const result = commands.followSessionMessage(update, Date.now())
      if (result.boardChanged) {
        this.showCommands(target, commands, result.settled)
      } else if (result.settled.length > 0) {
        this.settleCommandEntries(target, result.settled)
      }
      this.syncAgyCommandReconciler(sessionId, commands)
      if (result.unmatchedCompletion) {
        void this.reconcileBackgroundCommands(sessionId, commands, { checkTranscript: true })
      }
      if (
        (result.boardChanged || result.settled.length > 0) &&
        !this.prompting.has(sessionId) &&
        !this.runsCommands(sessionId)
      ) {
        this.triggerSwitchPending(sessionId)
      }
      return
    }
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
    if (target.context().replaying) return
    const inTurn = this.prompting.has(sessionId)
    let commands = this.agyCommands.get(sessionId)
    if (!commands) {
      if (!inTurn) return
      commands = new AgyCommands({
        onChange: () => {
          const current = this.targets.get(sessionId)
          const tracked = this.agyCommands.get(sessionId)
          if (!current || !tracked || tracked !== commands) return
          this.showCommands(current, tracked)
          this.syncAgyCommandReconciler(sessionId, tracked)
          if (!this.prompting.has(sessionId) && !this.runsCommands(sessionId)) {
            this.triggerSwitchPending(sessionId)
          }
        },
      })
      this.agyCommands.set(sessionId, commands)
    }
    const changed = commands.follow(update, inTurn, Date.now())
    this.bindBackgroundCommands(sessionId, commands)
    this.syncAgyCommandReconciler(sessionId, commands)
    if (!changed) return
    this.showCommands(target, commands)
    if (!inTurn && !this.runsCommands(sessionId)) this.triggerSwitchPending(sessionId)
  }

  /** The turn ended: the commands still running carry on, on the session board. */
  private carryCommands(sessionId: string, aborted = false): void {
    const commands = this.agyCommands.get(sessionId)
    const target = this.targets.get(sessionId)
    if (!commands || !target) return
    const changed = commands.turnEnded(aborted)
    this.syncAgyCommandReconciler(sessionId, commands)
    if (!changed) return
    this.bindBackgroundCommands(sessionId, commands)
    this.showCommands(target, commands)
  }

  private stopAgyCommandReconciler(sessionId: string): void {
    const timer = this.agyCommandReconcilers.get(sessionId)
    if (timer) {
      clearInterval(timer)
      this.agyCommandReconcilers.delete(sessionId)
    }
    this.agyReconciling.delete(sessionId)
  }

  /** Clears stale background command tracking when a session process reloads or restarts. */
  private clearSessionCommands(sessionId: string): void {
    this.stopAgyCommandReconciler(sessionId)
    this.agyBoundProbed.delete(sessionId)
    const prev = this.agyCommands.get(sessionId)
    if (!prev) return
    const hadVisible = prev.tasks().length > 0 || prev.running || prev.scheduledCount > 0
    prev.dispose()
    this.agyCommands.delete(sessionId)
    if (!hadVisible) return
    const target = this.targets.get(sessionId)
    if (!target) return
    target.apply({
      patches: [],
      effects: [
        { kind: 'tasks', tasks: [] },
        { kind: 'backgroundRunning', running: false, listed: false },
        { kind: 'scheduled', jobs: 0 },
      ],
    })
  }

  /** Marks all tracked background tasks stopped after agy reports an internal server restart. */
  private stopSessionCommandsForRestart(sessionId: string): void {
    const commands = this.agyCommands.get(sessionId)
    if (!commands) return
    const changed = commands.markAllStopped(t('session.backgroundTaskAlreadyExited'), Date.now())
    this.syncAgyCommandReconciler(sessionId, commands)
    if (!changed) return
    const target = this.targets.get(sessionId)
    if (target) this.showCommands(target, commands)
    if (!this.prompting.has(sessionId) && !this.runsCommands(sessionId)) {
      this.triggerSwitchPending(sessionId)
    }
  }

  /** Arms or disarms the periodic liveness reconciler while agy has running background commands. */
  private syncAgyCommandReconciler(sessionId: string, commands: AgyCommands): void {
    if (this.isClosed || this.agyCommands.get(sessionId) !== commands) {
      this.stopAgyCommandReconciler(sessionId)
      return
    }
    const intervalMs = this.hooks.agyCommandReconcileMs ?? DEFAULT_AGY_COMMAND_RECONCILE_MS
    if (!commands.hasReconcilableRunningTasks || intervalMs <= 0) {
      this.stopAgyCommandReconciler(sessionId)
      return
    }
    if (this.agyCommandReconcilers.has(sessionId)) return
    const timer = setInterval(() => {
      const current = this.agyCommands.get(sessionId)
      if (
        this.isClosed ||
        !current ||
        current !== commands ||
        !current.hasReconcilableRunningTasks
      ) {
        this.stopAgyCommandReconciler(sessionId)
        return
      }
      void this.reconcileBackgroundCommands(sessionId, current, { checkTranscript: true })
    }, intervalMs)
    timer.unref?.()
    this.agyCommandReconcilers.set(sessionId, timer)
  }

  /** Resolves a task's transcript completion record, discovering its log path first if missing. */
  private async resolveAgyTaskCompletion(
    sessionId: string,
    toolCallId: string,
    task: { command: string; startedAt: number; taskId: string | null; logPath: string | null },
    commands: AgyCommands,
  ): Promise<AgyTaskTranscriptCompletion | null> {
    const appDataDir =
      this.agyAppDataDirOf(sessionId) ??
      (this.hooks.agyAppDataDir
        ? await this.hooks.agyAppDataDir(sessionId)
        : await resolveAgyAppDataDir(sessionId, this.hooks.home)) ??
      DEFAULT_AGY_APP_DATA_DIR
    let logPath = task.logPath
    if (!task.taskId && !logPath) {
      const discovered = await findAgyTaskLogFromTranscript(
        sessionId,
        task.command,
        task.startedAt,
        this.hooks.home,
        appDataDir,
      )
      if (discovered) {
        commands.setResolvedLogPath(toolCallId, discovered)
        logPath = discovered
      }
    }
    if (!task.taskId && !logPath) return null
    return await findAgyTaskCompletionFromTranscript(
      sessionId,
      task.taskId,
      logPath,
      this.hooks.home,
      appDataDir,
    )
  }

  /**
   * Reconciles running agy background commands against the OS process tree and `transcript.jsonl`.
   * Converges tasks whose bound process exited, whose session root died, or whose transcript
   * confirms completion/cancellation so exited commands never remain stuck in running state.
   */
  private async reconcileBackgroundCommands(
    sessionId: string,
    commands: AgyCommands,
    options: { checkTranscript: boolean },
  ): Promise<void> {
    if (this.isClosed || this.agyCommands.get(sessionId) !== commands) return
    if (this.agyReconciling.has(sessionId)) return
    const active = commands.activeBackgroundCommands()
    if (active.length === 0 && commands.scheduledCount === 0) {
      this.stopAgyCommandReconciler(sessionId)
      return
    }
    this.agyReconciling.add(sessionId)
    try {
      const root = this.sessionProcessRoot(sessionId)
      const platform = this.hooks.platform ?? (process.platform as Platform)
      const control = this.hooks.processControl ?? processControl(platform)
      let changed = false
      let transcriptCandidates: typeof active = []

      if (root && control.listWithCommand) {
        const rows = await control.listWithCommand().catch(() => null)
        if (this.isClosed || this.agyCommands.get(sessionId) !== commands) return
        if (rows) {
          const rootGone = rows.length > 0 && !rows.some((row) => isProcess(row, root))
          if (rootGone) {
            for (const item of active) {
              const completed = options.checkTranscript
                ? await this.resolveAgyTaskCompletion(sessionId, item.toolCallId, item, commands)
                : null
              if (this.isClosed || this.agyCommands.get(sessionId) !== commands) return
              if (
                commands.markEnded(
                  item.toolCallId,
                  completed?.status ?? 'stopped',
                  completed?.summary ?? t('session.backgroundTaskAlreadyExited'),
                )
              ) {
                changed = true
              }
            }
            if (commands.markAllStopped(t('session.backgroundTaskAlreadyExited'))) {
              changed = true
            }
          } else {
            const unresolved: typeof active = []
            for (const item of active) {
              if (item.boundProcess) {
                const stillAlive = rows.some(
                  (row) =>
                    row.pid > 1 &&
                    row.pid !== root.pid &&
                    row.pid !== process.pid &&
                    isProcess(row, item.boundProcess!),
                )
                if (stillAlive) continue
                const fallbackRoots = findCommandRoots(
                  rows,
                  root,
                  control.platform,
                  item.command,
                  item.startedAt,
                )
                if (fallbackRoots.length > 0) continue
                const completed = options.checkTranscript
                  ? await this.resolveAgyTaskCompletion(sessionId, item.toolCallId, item, commands)
                  : null
                if (this.isClosed || this.agyCommands.get(sessionId) !== commands) return
                if (
                  commands.markEnded(
                    item.toolCallId,
                    completed?.status ?? 'completed',
                    completed?.summary ?? t('session.backgroundTaskAlreadyExited'),
                  )
                ) {
                  changed = true
                }
                continue
              }
              const roots = findCommandRoots(
                rows,
                root,
                control.platform,
                item.command,
                item.startedAt,
              )
              if (roots.length === 1) {
                commands.setBoundProcess(item.toolCallId, {
                  pid: roots[0]!.pid,
                  startedAt: roots[0]!.startedAt,
                })
              } else {
                unresolved.push(item)
              }
            }
            if (unresolved.length === 1 && commands.unboundBackgroundCommands().length === 1) {
              const item = unresolved[0]!
              const uniqueChild = findUniqueDirectChild(
                rows,
                root,
                control.platform,
                item.startedAt,
                commands.boundProcesses(),
              )
              if (uniqueChild) {
                commands.setBoundProcess(item.toolCallId, {
                  pid: uniqueChild.pid,
                  startedAt: uniqueChild.startedAt,
                })
                unresolved.length = 0
              }
            }
            transcriptCandidates = unresolved
          }
        } else {
          transcriptCandidates = active.filter((item) => !item.boundProcess)
        }
      } else {
        transcriptCandidates = active
      }

      if (options.checkTranscript) {
        for (const item of transcriptCandidates) {
          if (this.isClosed || this.agyCommands.get(sessionId) !== commands) return
          const completed = await this.resolveAgyTaskCompletion(
            sessionId,
            item.toolCallId,
            item,
            commands,
          )
          if (this.isClosed || this.agyCommands.get(sessionId) !== commands) return
          if (!completed) continue
          if (
            commands.markEnded(
              item.toolCallId,
              completed.status,
              completed.summary ?? t('session.backgroundTaskAlreadyExited'),
            )
          ) {
            changed = true
          }
        }
      }

      if (changed) {
        const target = this.targets.get(sessionId)
        if (target) this.showCommands(target, commands)
        if (!this.prompting.has(sessionId) && !this.runsCommands(sessionId)) {
          this.triggerSwitchPending(sessionId)
        }
      }
      this.syncAgyCommandReconciler(sessionId, commands)
    } finally {
      this.agyReconciling.delete(sessionId)
    }
  }

  /** Patches linked tool entries to their terminal status when background tasks settle or refine. */
  private settleCommandEntries(
    target: SessionTarget,
    settled: readonly {
      toolCallId: string
      status: Exclude<BackgroundTaskView['status'], 'running'>
    }[],
  ): void {
    const ctx = target.context()
    const patches: Patch[] = []
    for (const item of settled) {
      const entryId = findToolEntryId(ctx, item.toolCallId) ?? `t:${item.toolCallId}`
      const entry = ctx.thread.byId[entryId]
      if (entry?.kind !== 'tool') continue
      const nextStatus: ToolEntry['status'] =
        item.status === 'failed' ? 'failed' : item.status === 'stopped' ? 'cancelled' : 'completed'
      if (entry.status === nextStatus) continue
      patches.push({ op: 'entry.update', id: entryId, changes: { status: nextStatus } })
    }
    if (patches.length > 0) target.apply({ patches, effects: [] })
  }

  /** 记录 `session-router` 回传的当前会话专属子进程身份。 */
  private recordSessionProcess(sessionId: string, meta: unknown): void {
    const proc = readSessionProcessMeta(meta)
    if (!proc) return
    this.sessionProcesses.set(sessionId, proc)
    if (!this.agy || !this.agyUsageAwaitingChild || this.isClosed) return
    this.agyUsageAwaitingChild = false
    this.hooks.liveLimitsReady?.()
  }

  /** 返回当前会话对应的进程树根：优先采用 session-router 专属子进程，缺失时回退整条连接进程。 */
  private sessionProcessRoot(sessionId: string): ProcessId | undefined {
    return (
      this.sessionProcesses.get(sessionId) ??
      this.sessionProcesses.get(this.agyRootOf(sessionId)) ??
      this.hooks.process
    )
  }

  /**
   * 对新进入后台态（carried / shownInWait / 已分配 taskId）且尚未探测过的运行中命令，
   * 异步执行一次轻量进程树扫描；仅在唯一命中时绑定 `(pid, startedAt)`，供后续停止与提前退出确认使用。
   */
  private bindBackgroundCommands(sessionId: string, commands: AgyCommands): void {
    if (this.isClosed) return
    const root = this.sessionProcessRoot(sessionId)
    if (!root) return
    const platform = this.hooks.platform ?? (process.platform as Platform)
    const control = this.hooks.processControl ?? processControl(platform)
    if (!control.listWithCommand) return

    let probed = this.agyBoundProbed.get(sessionId)
    const pending = commands
      .unboundBackgroundCommands()
      .filter((item) => !probed?.has(item.toolCallId))
    if (pending.length === 0) return

    if (!probed) {
      probed = new Set<string>()
      this.agyBoundProbed.set(sessionId, probed)
    }
    for (const item of pending) probed.add(item.toolCallId)

    void control
      .listWithCommand()
      .then((rows) => {
        if (this.isClosed || this.agyCommands.get(sessionId) !== commands) return
        const unresolved: typeof pending = []
        for (const item of pending) {
          const roots = findCommandRoots(rows, root, control.platform, item.command, item.startedAt)
          if (roots.length === 1) {
            commands.setBoundProcess(item.toolCallId, {
              pid: roots[0]!.pid,
              startedAt: roots[0]!.startedAt,
            })
          } else {
            unresolved.push(item)
          }
        }
        // 保守兜底：对任意会通过脚本 `exec` 彻底改写 argv 的启动器，仅在当前所有未绑定活跃后台任务
        // 恰好仅剩 1 条、且 `root.pid` 下恰好仅新增了 1 个未绑定的时间窗内直接子进程时绑定，避免误杀。
        if (unresolved.length === 1 && commands.unboundBackgroundCommands().length === 1) {
          const item = unresolved[0]!
          const uniqueChild = findUniqueDirectChild(
            rows,
            root,
            control.platform,
            item.startedAt,
            commands.boundProcesses(),
          )
          if (uniqueChild) {
            commands.setBoundProcess(item.toolCallId, {
              pid: uniqueChild.pid,
              startedAt: uniqueChild.startedAt,
            })
          }
        }
      })
      .catch(() => {})
  }

  private showCommands(
    target: SessionTarget,
    commands: AgyCommands,
    settled?: readonly {
      toolCallId: string
      status: Exclude<BackgroundTaskView['status'], 'running'>
    }[],
  ): void {
    const ctx = target.context()
    const refinedIds = settled?.length ? new Set(settled.map((item) => item.toolCallId)) : null
    const patches: Patch[] = []
    const tasks = commands.tasks().map((task) => {
      if (!task.entryId) return task
      const entryId = findToolEntryId(ctx, task.id)
      const resolvedId = entryId ?? task.entryId
      if (task.status !== 'running') {
        const entry = ctx.thread.byId[resolvedId]
        const nextStatus: ToolEntry['status'] =
          task.status === 'failed'
            ? 'failed'
            : task.status === 'stopped'
              ? 'cancelled'
              : 'completed'
        if (
          entry?.kind === 'tool' &&
          entry.status !== nextStatus &&
          (entry.status === 'pending' ||
            entry.status === 'in_progress' ||
            refinedIds?.has(task.id) === true)
        ) {
          patches.push({ op: 'entry.update', id: resolvedId, changes: { status: nextStatus } })
        }
      }
      return entryId && entryId !== task.entryId ? { ...task, entryId } : task
    })
    target.apply({
      patches,
      effects: [
        { kind: 'tasks', tasks },
        { kind: 'backgroundRunning', running: commands.running, listed: false },
        { kind: 'scheduled', jobs: commands.scheduledCount },
      ],
    })
  }

  /**
   * Whether one of agy's commands or scheduled jobs outlived its turn and runs on, or one of its
   * sub-agents runs, which a restart would stop.
   */
  private runsCommands(sessionId: string): boolean {
    const commands = this.agyCommands.get(sessionId)
    return (
      commands?.running === true ||
      (commands?.scheduledCount ?? 0) > 0 ||
      this.subagents?.running(sessionId) === true
    )
  }

  /** The divider for a compaction agy ran without saying so, as the entry every agent gets. */
  private showCompaction(sessionId: string): void {
    const target = this.targets.get(sessionId)
    if (target) target.apply(createAgyCompactionOutput(target.context()))
  }

  /** Notes a call that writes a session's plan file (agy artifacts or OMP `local://*.md`). */
  private notePlanWrite(sessionId: string, update: SessionUpdate): void {
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
    if (this.omp) {
      const access = this.ompAccess.get(sessionId)
      if (access && (access.mode === OMP_PLAN_MODE || access.switchingTo === OMP_PLAN_MODE)) {
        const plan = extractOmpPlanWrite(update)
        if (plan !== null) access.lastPlanMarkdown = plan
      }
    }
    const plans = this.agyPlans.get(sessionId)
    if (!plans || !this.prompting.has(sessionId)) return
    const file = plans.calls.get(update.toolCallId) ?? planWrite(update, sessionId, plans.last)
    if (file === null) return
    plans.calls.set(update.toolCallId, file)
    if (update.status === 'completed') plans.written = { toolCallId: update.toolCallId, file }
  }

  /**
   * Ends a Plan mode turn that wrote agy's plan with the plan, read from agy's file, as an entry
   * that the user is asked to approve once the turn is over.
   */
  private async showPlan(sessionId: string): Promise<void> {
    const plans = this.agyPlans.get(sessionId)
    const written = plans?.written
    const target = this.targets.get(sessionId)
    if (!plans || !written || !target?.readAgentFile) return
    plans.last = written.file
    const access = this.agyAccess.get(sessionId)
    if (
      (access?.switching !== null &&
        access?.switching !== undefined &&
        access.switching !== PLAN_MODE) ||
      (access?.pending !== null && access?.pending !== undefined && access.pending !== PLAN_MODE)
    ) {
      return
    }
    const { config } = target.context().thread.session
    if (currentMode(config) !== PLAN_MODE) return
    const options = planOptions(config, [
      this.agyBuildModes.get(sessionId) ?? null,
      target.startMode(),
    ])
    if (!options) return
    const markdown = await target.readAgentFile(written.file)
    if (markdown === null || markdown.trim() === '' || this.targets.get(sessionId) !== target) {
      return
    }
    const ctx = target.context()
    // Its own entry: the call that wrote the file keeps its row when agy asked to write it.
    const toolId = findToolEntryId(ctx, written.toolCallId) ?? `t:${written.toolCallId}`
    const basePlanId = `${toolId}#plan`
    let entryId = basePlanId
    if (isEntryOccupied(ctx, entryId)) {
      for (let n = 2; ; n++) {
        const candidate = `${basePlanId}#${n}`
        if (!isEntryOccupied(ctx, candidate)) {
          entryId = candidate
          break
        }
      }
    }
    ctx.scope?.claimed?.add(entryId)
    const out: MapperOutput = { patches: [], effects: [] }
    addEntry(ctx, out, {
      kind: 'tool',
      id: entryId,
      title: t('antigravity.plan.title'),
      toolKind: 'switch_mode',
      status: 'completed',
      content: [{ type: 'markdown', markdown }],
      locations: [],
      permission: null,
      permissionResult: null,
      planVersion: planRevision(ctx.thread, entryId).version,
    })
    target.apply(out)
    const plan = { entryId, toolCallId: written.toolCallId, file: written.file, markdown, options }
    // The host ends the turn once the prompt has answered.
    this.clearAgyPlanTimer(sessionId)
    const timer = setTimeout(() => {
      if (this.agyPlanTimers.get(sessionId) === timer) this.agyPlanTimers.delete(sessionId)
      void this.proposePlan(sessionId, target, plan)
    }, 0)
    this.agyPlanTimers.set(sessionId, timer)
  }

  private clearAgyPlanTimer(sessionId: string): void {
    const timer = this.agyPlanTimers.get(sessionId)
    if (timer === undefined) return
    clearTimeout(timer)
    this.agyPlanTimers.delete(sessionId)
  }

  /**
   * Asks the user about agy's plan: build in a mode, which switches to it and sends what agy's
   * own terminal sends on approval, or keep planning in Plan mode with a note as the next message.
   */
  private async proposePlan(
    sessionId: string,
    target: SessionTarget,
    plan: AgyPlan,
  ): Promise<void> {
    // A turn that started meanwhile means the user went on without answering.
    if (this.targets.get(sessionId) !== target || this.isClosed || this.prompting.has(sessionId)) {
      return
    }
    let answer: PermissionAnswer
    try {
      answer = await target.requestPermission(
        {
          toolCallId: plan.toolCallId,
          toolEntryId: plan.entryId,
          output: { patches: [], effects: [] },
          options: plan.options,
          plan: plan.markdown,
        },
        // Nothing of agy's waits on the answer; the host settles the request when it must.
        new AbortController().signal,
      )
    } catch {
      return
    }
    const picked = optionAnswer(answer)
    if (picked === 'cancelled') return
    const mode = buildMode(picked.optionId)
    if (mode !== null) {
      try {
        const config = await this.setConfigOption(sessionId, MODE_OPTION, mode)
        target.apply({
          patches: [
            {
              op: 'session.update',
              changes: { config: mergeConfig(target.context().thread.session.config, config) },
            },
          ],
          effects: [],
        })
      } catch (error) {
        // The build still runs, in Plan mode, which asks before each change as Default does.
        this.hooks.log('warn', `Could not switch agy to ${mode}: ${(error as Error).message}`)
      }
      target.send(approved(plan.file), { approval: true })
    } else if (picked.optionId === KEEP_PLANNING && picked.note) {
      target.send(picked.note)
    }
  }

  async collect(
    sessionId: string,
    prompt: string | readonly PromptBlock[],
    options?: CollectOptions,
  ): Promise<string[]> {
    return (await this.collectWithUsage(sessionId, prompt, options)).texts
  }

  async collectWithUsage(
    sessionId: string,
    prompt: string | readonly PromptBlock[],
    options?: CollectOptions,
  ): Promise<CollectedTurn> {
    const startedAt = performance.now()
    const messages: { id: string | null; text: string }[] = []
    this.pending.delete(sessionId)
    const collector: HiddenCollector = {
      onUpdate: (update) => {
        if (
          update.sessionUpdate === 'agent_message_chunk' ||
          update.sessionUpdate === 'agent_thought_chunk' ||
          update.sessionUpdate === 'plan'
        ) {
          options?.onActivity?.()
        }
        if (update.sessionUpdate !== 'agent_message_chunk' || update.content.type !== 'text') return
        const id = update.messageId ?? null
        const last = messages.at(-1)
        if (last && (id === null || last.id === id)) last.text += update.content.text
        else messages.push({ id, text: update.content.text })
      },
      hadDenial: false,
      deniedTools: new Set(),
      cancelled: false,
    }
    this.collectors.set(sessionId, collector)
    let totalTokens: TokenTotals | null = null
    let totalModels: ModelTokens[] = []
    try {
      let result = await this.prompt(
        sessionId,
        typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : prompt,
      )
      if (result.tokens) totalTokens = addTokenTotals(totalTokens, result.tokens)
      if (result.models.length > 0) totalModels = addModels(totalModels, result.models)
      // Some ACP harnesses (e.g. agy acp) abort the active turn and return an empty end_turn when
      // a hidden permission request receives reject_once. Retry once with a plain-text instruction
      // so the model can still answer without tools.
      if (
        collector.hadDenial &&
        !collector.cancelled &&
        !this.isClosed &&
        result.stopReason === 'end_turn' &&
        messages.every((message) => message.text.trim() === '')
      ) {
        const denied = [...collector.deniedTools]
        collector.hadDenial = false
        collector.deniedTools.clear()
        messages.length = 0
        this.hooks.log(
          'info',
          `Hidden session ${sessionId} ended with no text after denying tool permission` +
            `${denied.length > 0 ? ` (${denied.join(', ')})` : ''}; retrying without tools`,
        )
        result = await this.prompt(sessionId, [
          { type: 'text', text: hiddenPermissionRecoveryPrompt(denied) },
        ])
        if (result.tokens) totalTokens = addTokenTotals(totalTokens, result.tokens)
        if (result.models.length > 0) totalModels = addModels(totalModels, result.models)
      }
    } finally {
      this.collectors.delete(sessionId)
      this.unregister(sessionId)
    }
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt))
    return {
      texts: messages.map((message) =>
        this.agy ? stripAgySystemMessage(message.text) : message.text,
      ),
      tokens: totalTokens,
      model: totalModels[0]?.model ?? null,
      models: totalModels,
      durationMs,
      coldStartMs: null,
    }
  }

  /**
   * Reads refreshed Antigravity plan limits in-process via `agy acp` 1.5.31+'s non-model `/usage`
   * slash command on a reusable hidden guest session hosted inside an already-running `agy acp`
   * child process (never spawning a second `agy` process or triggering `antigravity-cli#1884`).
   */
  private readAgyLiveLimits(existingLimits?: readonly PlanLimit[]): Promise<PlanLimit[] | null> {
    if (!this.agy || this.isClosed || !this.agyAcpUsageSupported) return Promise.resolve(null)
    if (this.agyUsageRead) return this.agyUsageRead
    const run = (async (): Promise<PlanLimit[] | null> => {
      const ensureGuest = async (): Promise<string | null> => {
        if (this.agyUsageGuest) {
          const { pid, sessionId } = this.agyUsageGuest
          const alive =
            pid === null || [...this.sessionProcesses.values()].some((proc) => proc.pid === pid)
          if (alive) return sessionId
          this.agyUsageGuest = null
        }
        try {
          const created = await this.call(() =>
            this.connection.agent.request(methods.agent.session.new, {
              cwd: this.hooks.home ?? os.homedir(),
              mcpServers: [],
              _meta: { [REUSE_CHILD_META]: true },
            }),
          )
          if (this.isClosed || typeof created.sessionId !== 'string' || !created.sessionId)
            return null
          const proc = readSessionProcessMeta(created._meta)
          this.agyUsageGuest = { sessionId: created.sessionId, pid: proc?.pid ?? null }
          this.agyUsageAwaitingChild = false
          this.pending.delete(created.sessionId)
          return created.sessionId
        } catch (error) {
          const message = (error as Error).message
          this.agyUsageAwaitingChild = /no active session process to reuse/i.test(message)
          this.hooks.log('warn', `Could not open agy acp /usage guest session: ${message}`)
          return null
        }
      }

      const queryGuest = (guestId: string): Promise<{ text: string; hung: boolean }> => {
        const chunks: string[] = []
        this.unregistered.delete(guestId)
        this.pending.delete(guestId)
        return new Promise<{ text: string; hung: boolean }>((resolve, reject) => {
          let settled = false
          let timeoutTimer: ReturnType<typeof setTimeout> | null = null
          let settleTimer: ReturnType<typeof setTimeout> | null = null

          const cleanup = (): void => {
            if (timeoutTimer) {
              clearTimeout(timeoutTimer)
              timeoutTimer = null
            }
            if (settleTimer) {
              clearTimeout(settleTimer)
              settleTimer = null
            }
            this.collectors.delete(guestId)
            this.pending.delete(guestId)
          }

          const finish = (result: { text: string; hung: boolean }): void => {
            if (settled) return
            settled = true
            cleanup()
            resolve(result)
          }

          const fail = (error: unknown): void => {
            if (settled) return
            settled = true
            cleanup()
            reject(error)
          }

          const armSettleTimer = (): void => {
            if (settleTimer) {
              clearTimeout(settleTimer)
              settleTimer = null
            }
            const joined = chunks.join('')
            const preview = parseAntigravityAcpUsage(joined, Date.now(), existingLimits)
            if (
              !preview ||
              (preview.usage.limits.length === 0 &&
                preview.usage.balances.length === 0 &&
                !preview.adminManaged)
            ) {
              return
            }
            settleTimer = setTimeout(() => {
              void this.cancel(guestId).catch(() => {})
              finish({ text: chunks.join(''), hung: true })
            }, AGY_ACP_USAGE_SETTLE_MS)
            settleTimer.unref?.()
          }

          const collector: HiddenCollector = {
            onUpdate: (update) => {
              if (
                update.sessionUpdate !== 'agent_message_chunk' ||
                update.content.type !== 'text'
              ) {
                return
              }
              chunks.push(update.content.text)
              armSettleTimer()
            },
            hadDenial: false,
            deniedTools: new Set(),
            cancelled: false,
          }
          this.collectors.set(guestId, collector)

          timeoutTimer = setTimeout(() => {
            void this.cancel(guestId).catch(() => {})
            const joined = chunks.join('')
            if (joined.trim().length > 0) {
              finish({ text: joined, hung: true })
            } else {
              fail(new Error('agy acp /usage timed out'))
            }
          }, AGY_ACP_USAGE_TIMEOUT_MS)
          timeoutTimer.unref?.()

          this.sendPrompt(guestId, [{ type: 'text', text: '/usage' }]).then(
            () => {
              finish({ text: chunks.join(''), hung: false })
            },
            (error) => {
              const joined = chunks.join('')
              if (joined.trim().length > 0) {
                finish({ text: joined, hung: true })
              } else {
                fail(error)
              }
            },
          )
        })
      }

      for (let attempt = 0; attempt < 2; attempt++) {
        const hadCachedGuest = this.agyUsageGuest !== null
        const guestId = await ensureGuest()
        if (!guestId) return null
        try {
          const { text, hung } = await queryGuest(guestId)
          if (hung) this.agyUsageGuest = null
          const now = Date.now()
          const parsed = parseAntigravityAcpUsage(text, now, existingLimits)
          if (!parsed) return null
          if (parsed.usage.balances.length > 0) {
            this.hooks.balances?.(parsed.usage.balances)
          }
          if (parsed.usage.limits.length === 0) {
            if (parsed.adminManaged) {
              this.hooks.limitsAdminManaged?.(now)
              return []
            }
            if (parsed.usage.balances.length > 0) return []
            return parsed.hasQuotaSection ? null : []
          }
          return parsed.usage.limits
        } catch (error) {
          this.agyUsageGuest = null
          if (hadCachedGuest && attempt === 0 && !this.isClosed) continue
          this.hooks.log(
            'warn',
            `In-process agy acp /usage read failed: ${(error as Error).message}`,
          )
          return null
        }
      }
      return null
    })().finally(() => {
      if (this.agyUsageRead === run) this.agyUsageRead = null
    })
    this.agyUsageRead = run
    return run
  }

  /**
   * `_session/steering`: sends a message into the running turn. With `promptRequired`, an agent
   * with no turn running answers so instead of starting one, and the message stays Kettu's.
   */
  async steer(
    sessionId: string,
    prompt: readonly PromptBlock[],
  ): Promise<'injected' | 'promptRequired'> {
    if (this.agy && steersAgy(this.version)) {
      // Wait for an in-flight pre-prompt setup on this session to hand off synchronously to
      // `this.chains` instead of returning `promptRequired` during the config/metrics gap.
      const pending = this.pendingPrompts.get(sessionId)
      if (!this.chains.has(sessionId) && pending && pending.size > 0) {
        await Promise.all([...pending].map((item) => item.done))
      }
      // agy takes the message as a prompt of its own, which ends the one before it.
      const chain = this.chains.get(sessionId)
      if (!chain) return 'promptRequired'
      this.flushAgySuggestionBoundary(sessionId, this.targets.get(sessionId), false)
      const before = this.agyWait?.generationOf(sessionId)
      const outcome = await chain.steer(() => this.sendPrompt(sessionId, prompt))
      if (this.isClosed || this.chains.get(sessionId) !== chain) return outcome // Its turn ended.
      this.flushAgySuggestionBoundary(sessionId, this.targets.get(sessionId), false)
      if (outcome === 'injected') {
        this.agyTurnNotice.delete(sessionId)
        this.agyNotFoundRetry.get(sessionId)?.noteProgress()
        const isCompact = sentCompact(prompt)
        this.agyWait?.onSteered(sessionId, before, { compact: isCompact })
        this.agyStreamRetry?.onActivity(sessionId)
        const state = this.agySuggestions.get(sessionId)
        if (isCompact) {
          if (compactsAgy(this.version)) this.agyPendingCompact.start(sessionId, true)
          if (state) state.isCompact = true
        } else {
          this.agyPendingCompact.end(sessionId)
          if (state) state.isCompact = false
        }
      }
      return outcome
    }
    const before = this.ompWait?.generationOf(sessionId)
    const response = await this.call(() =>
      this.connection.agent.request<{ outcome?: unknown }>('_session/steering', {
        sessionId,
        prompt: contentBlocks(prompt, this.agy),
        _meta: { steering: { idleBehavior: 'promptRequired' } },
      }),
    )
    if (response?.outcome === 'injected') {
      this.ompWait?.onSteered(sessionId, before)
      return response.outcome
    }
    if (response?.outcome === 'promptRequired') {
      return response.outcome
    }
    throw new AgentRequestError(
      'agent_error',
      `Unexpected steering outcome ${JSON.stringify(response?.outcome)}`,
    )
  }

  /** 等待当前会话挂起的配置队列与 agy 重启全部完成；若等待期间被取消则返回 false。 */
  private async waitForPendingConfig(
    sessionId: string,
    pending: PendingPrompt,
    settled: Promise<'cancelled'>,
  ): Promise<boolean> {
    for (;;) {
      if (pending.cancelled) return false
      if (this.isClosed) throw new AgentRequestError('closed', 'The agent connection closed')
      const queued = this.configQueues.get(sessionId)
      if (queued) {
        const outcome = await Promise.race([queued.then(() => 'done' as const), settled])
        if (outcome === 'cancelled' || pending.cancelled) return false
        continue
      }
      const restarting = this.agyAccess.get(sessionId)?.restarting
      if (restarting) {
        const outcome = await Promise.race([restarting.then(() => 'done' as const), settled])
        if (outcome === 'cancelled' || pending.cancelled) return false
        continue
      }
      return true
    }
  }

  /** 取消指定会话所有尚在 `session/prompt` 前置准备中的待发送回合。 */
  private cancelPendingPrompts(sessionId: string, trace: AcpCancelTrace | null = null): boolean {
    const group = this.pendingPrompts.get(sessionId)
    if (!group || group.size === 0) return false
    this.pendingPrompts.delete(sessionId)
    for (const pending of group) pending.cancel(trace)
    return true
  }

  /** 连接关闭时拒绝全部尚在前置准备中的待发送回合，避免永久挂起。 */
  private rejectAllPendingPrompts(): void {
    if (this.pendingPrompts.size === 0) return
    const closedError = new AgentRequestError('closed', 'The agent connection closed')
    const groups = [...this.pendingPrompts.values()]
    this.pendingPrompts.clear()
    for (const group of groups) {
      for (const pending of group) pending.reject(closedError)
    }
  }

  /** 输出 ACP 取消链路的关键阶段耗时打点（cancel 下发、ACP 响应、prompt 退出与收尾耗时）。 */
  private logCancelTiming(
    sessionId: string,
    outcome: {
      stopReason: PromptResult['stopReason'] | null
      failed: boolean
      pendingSwitch: boolean
      cancelledWhileWaitingConfig?: boolean
    },
    traceOverride?: AcpCancelTrace | null,
  ): void {
    const trace = traceOverride !== undefined ? traceOverride : this.cancelTraces.get(sessionId)
    if (!trace) return
    if (traceOverride === undefined) {
      this.cancelTraces.delete(sessionId)
    }
    const exitAt = performance.now()
    const cancelNotifyMs =
      trace.notifiedAt !== null ? elapsedMs(trace.startedAt, trace.notifiedAt) : null
    const acpResponseMs =
      trace.responseAt !== null ? elapsedMs(trace.startedAt, trace.responseAt) : null
    const promptExitMs = elapsedMs(trace.startedAt, exitAt)
    const postResponseMs = trace.responseAt !== null ? elapsedMs(trace.responseAt, exitAt) : null
    this.hooks.log('info', 'acp cancel timing', {
      sessionId,
      cancelNotifyMs,
      acpResponseMs,
      promptExitMs,
      postResponseMs,
      stopReason: outcome.stopReason,
      failed: outcome.failed,
      pendingSwitch: outcome.pendingSwitch,
      ...(outcome.cancelledWhileWaitingConfig ? { cancelledWhileWaitingConfig: true } : {}),
    })
  }

  async cancel(sessionId: string): Promise<void> {
    this.clearAgyPlanTimer(sessionId)
    const collector = this.collectors.get(sessionId)
    if (collector) collector.cancelled = true
    const startedAt = performance.now()
    if (this.agy) {
      this.agyNotFoundRetry.get(sessionId)?.cancel()
      this.finishAgySuggestion(sessionId, this.targets.get(sessionId), 'abort')
    }
    const isPrompting = this.prompting.has(sessionId)
    // 若当前没有已发出的 prompt，仅存在前置准备中的待发送 prompt，直接取消等待而不向后端提前发无效 cancel。
    if (!isPrompting && this.pendingPrompts.has(sessionId)) {
      const doneAt = performance.now()
      this.cancelPendingPrompts(sessionId, {
        startedAt,
        notifiedAt: doneAt,
        responseAt: doneAt,
      })
      this.cancelTraces.delete(sessionId)
      return
    }
    if (this.pendingPrompts.has(sessionId)) {
      const doneAt = performance.now()
      this.cancelPendingPrompts(sessionId, {
        startedAt,
        notifiedAt: doneAt,
        responseAt: doneAt,
      })
    }
    const trace: AcpCancelTrace = {
      startedAt,
      notifiedAt: null,
      responseAt: null,
    }
    if (isPrompting) {
      this.cancelTraces.set(sessionId, trace)
    }
    await this.call(() => this.connection.agent.notify(methods.agent.session.cancel, { sessionId }))
    trace.notifiedAt = performance.now()
  }

  private async requestSetMode(sessionId: string, modeId: string): Promise<void> {
    await this.call(() =>
      this.connection.agent.request(methods.agent.session.setMode, { sessionId, modeId }),
    )
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    const ompAccess = this.ompAccess.get(sessionId)
    if (ompAccess && !ompAccess.nativeMode && isOmpMode(modeId)) {
      await this.setConfigOption(sessionId, OMP_MODE_OPTION, modeId)
      return
    }
    await this.requestSetMode(sessionId, modeId)
  }

  /** Runs config mutations for a session strictly one at a time so restarts snapshot settled config. */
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

  setConfigOption(
    sessionId: string,
    optionId: string,
    value: string | boolean,
  ): Promise<ConfigOption[]> {
    return this.applyConfigOption(sessionId, optionId, value)
  }

  private applyConfigOption(
    sessionId: string,
    optionId: string,
    value: string | boolean,
    fallbackConfig?: readonly ConfigOption[],
  ): Promise<ConfigOption[]> {
    return this.serializeConfig(sessionId, async () => {
      const grokAccess = this.grokAccess.get(sessionId)
      if (grokAccess && !grokAccess.nativeMode) {
        if (optionId === GROK_MODE_OPTION && typeof value === 'string' && isGrokMode(value)) {
          return this.switchGrokMode(sessionId, grokAccess, value)
        }
        const config = await this.requestConfig(sessionId, optionId, value, fallbackConfig)
        grokAccess.config = withGrokMode(config, grokAccess.mode)
        return grokAccess.config
      }
      const ompAccess = this.ompAccess.get(sessionId)
      if (ompAccess && !ompAccess.nativeMode) {
        if (optionId === OMP_MODE_OPTION && typeof value === 'string' && isOmpMode(value)) {
          return this.switchOmpMode(sessionId, ompAccess, value)
        }
        const config = await this.requestConfig(sessionId, optionId, value, fallbackConfig)
        ompAccess.config = withOmpMode(config, ompAccess.mode, ompAccess.supportsPlan)
        return ompAccess.config
      }
      const access = this.agyAccess.get(sessionId)
      if (access) {
        await access.restarting
      }
      if (this.agy && optionId === MODE_OPTION && value === PLAN_MODE) {
        const mode =
          this.agyMode(sessionId) ??
          currentMode(this.targets.get(sessionId)?.context().thread.session.config ?? [])
        if (mode !== null && mode !== PLAN_MODE) this.agyBuildModes.set(sessionId, mode)
      }
      if (access && optionId === MODE_OPTION && typeof value === 'string') {
        // Entering/leaving full access or cancelling a pending full-access switch goes via switchAccess.
        if ((this.fullAccess && value === FULL_ACCESS) || access.full || access.pending !== null) {
          const switched = await this.switchAccess(sessionId, access, value)
          if (switched) return switched
        }
        // Managed Auto mode keeps the underlying agy process in default so Kettu evaluates every ask.
        if (value === AUTO_MODE) {
          let base = access.config
          if (access.rawMode !== HELD_MODE) {
            base = await this.requestConfig(sessionId, MODE_OPTION, HELD_MODE)
            access.rawMode = currentMode(base) ?? HELD_MODE
          }
          access.managedAuto = true
          access.config = this.formatAgyConfig(base, access, this.pendingState(sessionId, access))
          return access.config
        }
        // Returning from managed Auto to default needs no RPC when the underlying process is already in default.
        if (value === HELD_MODE && access.managedAuto && access.rawMode === HELD_MODE) {
          access.managedAuto = false
          access.config = this.formatAgyConfig(
            withModeValue(access.config, HELD_MODE),
            access,
            this.pendingState(sessionId, access),
          )
          return access.config
        }
        access.managedAuto = false
      }
      if (
        this.codebuddy &&
        this.codebuddyUnsyncedModels.has(sessionId) &&
        !this.isModelOption(sessionId, optionId, fallbackConfig) &&
        isCodebuddyModelDependentOption(
          optionId,
          this.targets.get(sessionId)?.context().thread.session.config ??
            this.sessionModelConfigs.get(sessionId) ??
            fallbackConfig ??
            [],
        )
      ) {
        await this.syncCodebuddyModel(sessionId)
      }
      const config = await this.requestConfig(sessionId, optionId, value, fallbackConfig)
      if (!access) {
        const pendingSync = this.syncAgyWindowModel(sessionId, config, true)
        if (pendingSync) await pendingSync
        return config
      }
      access.rawMode = currentMode(config) ?? access.rawMode
      const nextBase =
        optionId === MODE_OPTION ? mergePreservedConfig(access.config, config) : config
      access.config = this.formatAgyConfig(nextBase, access, this.pendingState(sessionId, access))
      const pendingSync = this.syncAgyWindowModel(sessionId, access.config, true)
      if (pendingSync) await pendingSync
      return access.config
    })
  }

  private async requestConfig(
    sessionId: string,
    optionId: string,
    value: string | boolean,
    fallbackConfig?: readonly ConfigOption[],
  ): Promise<ConfigOption[]> {
    if (
      this.agy &&
      isAgyModelOptionId(optionId, this.agyKnownConfig(sessionId)) &&
      !isValidAgyModelId(value)
    ) {
      throw new AgentRequestError(
        'agent_error',
        t('antigravity.model.invalid', { model: String(value) }),
      )
    }
    const wireValue = this.cursor
      ? encodeCursorConfigValue(optionId, value, this.cursorBooleanSelects, {
          fallbackString: true,
        })
      : value
    const isModelSwitch =
      typeof wireValue === 'string' && this.isModelOption(sessionId, optionId, fallbackConfig)
    if (isModelSwitch && this.legacyModelSessions.has(sessionId)) {
      try {
        const updated = await this.requestSessionModel(
          sessionId,
          optionId,
          wireValue,
          fallbackConfig,
        )
        if (this.codebuddy) this.markCodebuddyModelSynced(sessionId)
        return updated
      } catch (error) {
        if (!(error instanceof AgentRequestError && error.code === -32601)) throw error
        // Agent did not accept legacy `session/set_model`; fall back to `session/set_config_option`.
        this.legacyModelSessions.delete(sessionId)
      }
    }
    let response
    try {
      response = await this.call(() =>
        this.connection.agent.request(
          methods.agent.session.setConfigOption,
          typeof wireValue === 'boolean'
            ? { sessionId, configId: optionId, type: 'boolean', value: wireValue }
            : { sessionId, configId: optionId, value: wireValue },
        ),
      )
    } catch (error) {
      if (
        isModelSwitch &&
        (this.hermes || this.codebuddy || optionId === 'model') &&
        error instanceof AgentRequestError &&
        error.code === -32601
      ) {
        this.legacyModelSessions.add(sessionId)
        const updated = await this.requestSessionModel(
          sessionId,
          optionId,
          wireValue,
          fallbackConfig,
        )
        if (this.codebuddy) this.markCodebuddyModelSynced(sessionId)
        return updated
      }
      if (
        this.agy &&
        isAgyModelOptionId(optionId, this.agyKnownConfig(sessionId)) &&
        isAgyPoisonedModelError(error)
      ) {
        this.agyPoisonedSessions.add(sessionId)
      }
      throw error
    }
    if (this.codebuddy && isModelSwitch) {
      this.markCodebuddyModelSynced(sessionId)
    }
    let mapped = this.config(response.configOptions, null)
    if (this.hermes) {
      const reconciled = this.withHermesConfig(mapped)
      this.sessionModelConfigs.set(sessionId, reconciled)
      return reconciled
    }
    if (this.agy) {
      if (isModelSwitch) {
        const { config: clampedConfig, clamped } = clampConfigThoughtLevel(mapped)
        if (clamped) {
          try {
            const effortRes = await this.call(() =>
              this.connection.agent.request(methods.agent.session.setConfigOption, {
                sessionId,
                configId: clamped.id,
                value: clamped.value,
              }),
            )
            mapped = clampConfigThoughtLevel(this.config(effortRes.configOptions, null)).config
          } catch {
            mapped = clampedConfig
          }
        }
      }
      const prevCached = this.agySessionConfigs.get(sessionId) ?? []
      const baseCached = isModelSwitch
        ? prevCached.filter((option) => option.category !== 'thought_level')
        : prevCached
      const merged = mergePreservedConfig(baseCached, mapped)
      this.agySessionConfigs.set(sessionId, merged)
      const modelOption = agyModelOptionOf(merged)
      if (modelOption && isValidAgyModelId(modelOption.value)) {
        this.agyPoisonedSessions.delete(sessionId)
      }
    }
    return mapped
  }

  private hasNativeModelOption(configOptions: Parameters<typeof mapConfig>[0]): boolean {
    return (configOptions ?? []).some(
      (option) =>
        option.category === 'model' &&
        (option.type !== 'select' || (option.options?.length ?? 0) > 0),
    )
  }

  private isModelOption(
    sessionId: string,
    optionId: string,
    fallbackConfig?: readonly ConfigOption[],
  ): boolean {
    if (optionId === 'model') return true
    if (this.codebuddyUnsyncedModels.get(sessionId)?.optionId === optionId) return true
    const known =
      this.targets.get(sessionId)?.context().thread.session.config ??
      this.sessionModelConfigs.get(sessionId) ??
      fallbackConfig ??
      []
    return known.some((option) => option.id === optionId && option.category === 'model')
  }

  private noteCodebuddyUnsyncedModel(
    sessionId: string,
    config: readonly ConfigOption[],
    options: SessionOptions,
  ): void {
    if (!this.codebuddy) return
    if (options.hidden === 'options' || options.hidden === 'limits') {
      this.codebuddyUnsyncedModels.delete(sessionId)
      this.codebuddySyncedModels.add(sessionId)
      return
    }
    this.codebuddySyncedModels.delete(sessionId)
    const selection = codebuddyModelSelection(config)
    if (selection) this.codebuddyUnsyncedModels.set(sessionId, selection)
    else this.codebuddyUnsyncedModels.delete(sessionId)
  }

  private markCodebuddyModelSynced(sessionId: string): void {
    this.codebuddySyncedModels.add(sessionId)
    this.codebuddyUnsyncedModels.delete(sessionId)
  }

  private async syncCodebuddyModel(sessionId: string): Promise<CodebuddyModelSyncResult> {
    if (!this.codebuddy || this.isClosed) return { status: 'synced', config: null }
    const pending = this.codebuddyUnsyncedModels.get(sessionId)
    if (!pending) return { status: 'synced', config: null }
    try {
      const updated = await this.requestConfig(sessionId, pending.optionId, pending.value)
      return { status: 'synced', config: updated }
    } catch (error) {
      if (this.isClosed || (error instanceof AgentRequestError && error.kind === 'closed')) {
        return { status: 'synced', config: null }
      }
      if (error instanceof AgentRequestError && error.code === -32601) {
        this.markCodebuddyModelSynced(sessionId)
        this.hooks.log(
          'warn',
          `CodeBuddy session ${sessionId} does not support syncing initial model ${pending.value}: ${error.message}`,
        )
        return { status: 'unsupported' }
      }
      this.hooks.log(
        'warn',
        `CodeBuddy session ${sessionId} failed to sync initial model ${pending.value}: ${(error as Error).message}`,
      )
      return { status: 'failed', model: pending.value, error }
    }
  }

  private codebuddySyncError(model: string, error: unknown): AgentRequestError {
    if (
      error instanceof AgentRequestError &&
      (error.kind === 'closed' || error.kind === 'auth_required')
    ) {
      return error
    }
    const detail = error instanceof Error ? error.message : String(error)
    return new AgentRequestError(
      'agent_error',
      t('codebuddy.model.syncFailed', {
        agent: this.hooks.name ?? 'Codebuddy Code',
        model,
        error: detail,
      }),
      error instanceof AgentRequestError ? error.code : null,
      error instanceof AgentRequestError ? error.data : undefined,
    )
  }

  private async ensureCodebuddyModelBeforePrompt(
    sessionId: string,
    pending: PendingPrompt,
    settled: Promise<'cancelled'>,
  ): Promise<boolean> {
    if (!this.codebuddy || !this.codebuddyUnsyncedModels.has(sessionId)) return true
    for (let attempt = 0; attempt < 2; attempt++) {
      if (pending.cancelled) return false
      if (this.isClosed) throw new AgentRequestError('closed', 'The agent connection closed')
      if (!this.codebuddyUnsyncedModels.has(sessionId)) return true
      const box: { result: CodebuddyModelSyncResult | null } = { result: null }
      // Queue each attempt on the per-session config tail so prompt cancellation interrupts
      // waiting via `waitForPendingConfig` and concurrent config calls stay strictly ordered.
      void this.serializeConfig(sessionId, async () => {
        const outcome = await this.syncCodebuddyModel(sessionId)
        box.result = outcome
        if (
          outcome.status !== 'synced' ||
          !outcome.config ||
          outcome.config.length === 0 ||
          this.isClosed
        ) {
          return
        }
        const target = this.targets.get(sessionId)
        if (!target) return
        const current = target.context().thread.session.config
        const merged = mergeConfig(current, outcome.config)
        if (JSON.stringify(current) !== JSON.stringify(merged)) {
          target.apply({
            patches: [{ op: 'session.update', changes: { config: merged } }],
            effects: [],
          })
        }
      })
      if (!(await this.waitForPendingConfig(sessionId, pending, settled))) return false
      if (pending.cancelled) return false
      if (this.isClosed) throw new AgentRequestError('closed', 'The agent connection closed')
      if (!this.codebuddyUnsyncedModels.has(sessionId)) return true
      const settledOutcome = box.result
      if (
        !settledOutcome ||
        settledOutcome.status === 'synced' ||
        settledOutcome.status === 'unsupported'
      ) {
        return true
      }
      if (
        attempt === 0 &&
        !(
          settledOutcome.error instanceof AgentRequestError &&
          settledOutcome.error.kind === 'auth_required'
        )
      ) {
        continue
      }
      throw this.codebuddySyncError(settledOutcome.model, settledOutcome.error)
    }
    return true
  }

  /**
   * Sends ACP `session/set_model` for agents (such as Hermes ACP) that expose session models via
   * `SessionModelState` rather than `configOptions`, returning the updated `ConfigOption[]`.
   */
  private async requestSessionModel(
    sessionId: string,
    optionId: string,
    modelId: string,
    fallbackConfig?: readonly ConfigOption[],
  ): Promise<ConfigOption[]> {
    const rawResponse = await this.call(() =>
      this.connection.agent.request('session/set_model', { sessionId, modelId }),
    )
    const responseRecord =
      typeof rawResponse === 'object' && rawResponse !== null
        ? (rawResponse as {
            configOptions?: Parameters<typeof mapConfig>[0]
            _meta?: Record<string, unknown> | null
          })
        : null
    if (Array.isArray(responseRecord?.configOptions)) {
      const mapped = this.config(responseRecord.configOptions, null, responseRecord._meta)
      const reconciled = this.hermes ? this.withHermesConfig(mapped) : mapped
      this.sessionModelConfigs.set(sessionId, reconciled)
      return reconciled
    }
    const current =
      this.sessionModelConfigs.get(sessionId) ??
      this.targets.get(sessionId)?.context().thread.session.config ??
      (fallbackConfig ? [...fallbackConfig] : [])
    const base = this.hermes ? this.withHermesConfig(current) : current
    const reportedModelState = readHermesSessionModelState(
      responseRecord?._meta?.[SESSION_MODELS_META],
    )
    const reportedModel = sessionModelStateConfigOption(reportedModelState)
    if (reportedModelState && reportedModel) {
      let next: ConfigOption[]
      if (reportedModelState.availableModels.length > 0) {
        const index = base.findIndex(
          (option) =>
            option.type === 'select' &&
            (option.id === optionId || option.category === 'model' || option.id === 'model'),
        )
        next =
          index >= 0
            ? base.map((option, i) => (i === index ? { ...reportedModel, id: option.id } : option))
            : [...base, reportedModel]
      } else {
        next = withModelChoiceValue(base, optionId, reportedModelState.currentModelId)
      }
      const reconciled = this.hermes ? this.withHermesConfig(next) : next
      this.sessionModelConfigs.set(sessionId, reconciled)
      return reconciled
    }
    const updated = withModelChoiceValue(base, optionId, modelId)
    this.sessionModelConfigs.set(sessionId, updated)
    return updated
  }

  private withHermesConfig(config: readonly ConfigOption[]): ConfigOption[] {
    return mergeHermesModelConfig(config, this.hermesConfigOption, this.hermesProviderKeys)
  }

  /**
   * Reconciles live ACP session options with Hermes's `config.yaml` model catalog and records
   * sessions whose model option originated from legacy `SessionModelState` (`models`) so
   * in-session switches route cleanly to `session/set_model`.
   */
  private async openedHermes(
    sessionId: string,
    config: ConfigOption[],
    hasNativeModelOption: boolean,
    options?: SessionOptions,
  ): Promise<ConfigOption[]> {
    let next = config
    if (this.hermes) {
      if (options?.providerLaunch) {
        // Temporary provider-run homes only mirror `providers.kettu`; never read them back into
        // the session's model list as duplicate bare entries.
        this.hermesConfigOption = null
      } else {
        const read = await readHermesConfigOption({
          env: this.hooks.env,
          home: this.hooks.home,
          platform: this.hooks.platform,
        })
        this.hermesConfigOption = read.option
        this.hermesProviderKeys = read.providerKeys
        next = this.withHermesConfig(config)
      }
    }
    const hasModel = next.some((option) => option.category === 'model')
    if (!hasNativeModelOption && hasModel) {
      this.legacyModelSessions.add(sessionId)
    } else if (hasNativeModelOption) {
      this.legacyModelSessions.delete(sessionId)
    }
    if (this.hermes || this.legacyModelSessions.has(sessionId)) {
      this.sessionModelConfigs.set(sessionId, next)
    }
    return next
  }

  /**
   * A model API for a harness Kettu runs through a driver of its own, which this ACP process is
   * not, such as Cline when its SDK did not start: the session fails rather than run on the
   * user's own account.
   */
  private refuseDriverProvider(options: SessionOptions): void {
    if (options.providerLaunch?.clineProvider) {
      throw new AgentRequestError('agent_error', t('cline.provider.needsSdk'))
    }
  }

  /**
   * Aligns a provider session's ACP model config option with the model its launch names
   * (`acpModel`, and `GEMINI_MODEL` for Gemini CLI) when the harness reports a different default
   * after `session/new` / `load` / `resume` / `fork`. A launch that names `acpModel` is held to
   * it: a harness that omits a model option or stays on another model fails closed instead.
   */
  private openedProviderModel(
    sessionId: string,
    config: ConfigOption[],
    options: SessionOptions,
  ): Promise<ConfigOption[]> {
    return applyOpenedProviderModel({
      sessionId,
      config,
      options,
      gemini: this.gemini,
      agy: this.agy,
      setModel: (optionId, model, current) =>
        this.applyConfigOption(sessionId, optionId, model, current ?? config),
      log: (level, message) => this.hooks.log(level, message),
    })
  }

  isAgySessionPoisoned(sessionId: string): boolean {
    return this.agy && this.agyPoisonedSessions.has(sessionId)
  }

  /** 返回 Antigravity 会话当前已知的合并配置快照（覆盖顺序：缓存 < 目标状态 < 托管态）。 */
  private agyKnownConfig(sessionId: string): ConfigOption[] {
    const cached = this.agySessionConfigs.get(sessionId) ?? []
    const target = this.targets.get(sessionId)?.context().thread.session.config ?? []
    const access = this.agyAccess.get(sessionId)?.config ?? []
    return mergePreservedConfig(mergePreservedConfig(cached, target), access)
  }

  /**
   * 校验并兜底 Antigravity 会话初始/恢复后的模型配置：
   * 若 `model` 选项为空串、缺省哨兵或未解析占位符且存在有效可选模型，自动回落至可用默认模型。
   */
  private async ensureAgyModelForSession(
    sessionId: string,
    config: ConfigOption[],
    options: { applyRemote: boolean; preferredModel?: unknown; requireModelOption?: boolean },
  ): Promise<ConfigOption[]> {
    if (!this.agy) return config
    let current = sanitizeAgyModelChoices(config)
    const modelOption = agyModelOptionOf(current)
    if (hasEmptyAgyModelTable(current, { requireModelOption: options.requireModelOption })) {
      this.agyPoisonedSessions.add(sessionId)
      this.hooks.log(
        'warn',
        `agy session ${sessionId} initialized with an empty model table; marking subprocess for eviction`,
      )
      this.agySessionConfigs.set(sessionId, current)
      return current
    }
    if (!modelOption || isValidAgyModelId(modelOption.value)) {
      if (modelOption && isValidAgyModelId(modelOption.value)) {
        this.agyPoisonedSessions.delete(sessionId)
      }
      this.agySessionConfigs.set(sessionId, current)
      return current
    }
    const fallback = pickFallbackAgyModel(modelOption, options.preferredModel)
    if (fallback === null) {
      this.agyPoisonedSessions.add(sessionId)
      this.hooks.log(
        'warn',
        `agy session ${sessionId} reported invalid model (${JSON.stringify(modelOption.value)}) with no valid fallback choice`,
      )
      this.agySessionConfigs.set(sessionId, current)
      return current
    }
    if (!options.applyRemote) {
      current = withAgyModelValue(current, modelOption.id, fallback)
      this.agyPoisonedSessions.delete(sessionId)
      this.agySessionConfigs.set(sessionId, current)
      return current
    }
    this.hooks.log(
      'warn',
      `agy session ${sessionId} reported invalid model (${JSON.stringify(modelOption.value)}); falling back to ${fallback}`,
    )
    try {
      const updated = await this.requestConfig(sessionId, modelOption.id, fallback)
      current = mergePreservedConfig(current, updated)
      const afterModel = agyModelOptionOf(current)
      if (afterModel && isValidAgyModelId(afterModel.value)) {
        this.agyPoisonedSessions.delete(sessionId)
      }
    } catch (error) {
      if (isAgyPoisonedModelError(error)) {
        this.agyPoisonedSessions.add(sessionId)
      }
      this.hooks.log(
        'warn',
        `agy session ${sessionId} failed to apply fallback model ${fallback}: ${(error as Error).message}`,
      )
    }
    this.agySessionConfigs.set(sessionId, current)
    return current
  }

  /** 在向 Antigravity 发送 `session/prompt` 前核验模型参数，避免透传空/占位 `plan model`。 */
  private async ensureAgyModelBeforePrompt(
    sessionId: string,
    isAborted?: () => boolean,
  ): Promise<void> {
    if (!this.agy) return
    const current = this.agyKnownConfig(sessionId)
    const modelOption = agyModelOptionOf(current)
    if (!modelOption || isValidAgyModelId(modelOption.value)) return
    const fallback = pickFallbackAgyModel(modelOption)
    if (fallback !== null) {
      try {
        const updated = await this.setConfigOption(sessionId, modelOption.id, fallback)
        if (this.isClosed || this.unregistered.has(sessionId)) return
        const merged = mergePreservedConfig(current, updated)
        if (
          this.agySessionConfigs.has(sessionId) ||
          this.agyAccess.has(sessionId) ||
          this.targets.has(sessionId)
        ) {
          this.agySessionConfigs.set(sessionId, merged)
        }
        const afterModel = agyModelOptionOf(merged)
        if (!afterModel || isValidAgyModelId(afterModel.value)) {
          this.agyPoisonedSessions.delete(sessionId)
          this.targets.get(sessionId)?.apply({
            patches: [{ op: 'session.update', changes: { config: merged } }],
            effects: [],
          })
          return
        }
        if (isAborted?.()) return
      } catch (error) {
        if (isAborted?.() || this.isClosed) return
        this.hooks.log(
          'warn',
          `agy session ${sessionId} pre-prompt fallback model ${fallback} failed: ${(error as Error).message}`,
        )
      }
    }
    if (isAborted?.() || this.isClosed) return
    this.agyPoisonedSessions.add(sessionId)
    throw new AgentRequestError(
      'agent_error',
      t('antigravity.model.notSpecified', { agent: this.hooks.name ?? 'Google Antigravity' }),
    )
  }

  private applyRouterCapabilities(params: unknown): void {
    if (typeof params !== 'object' || params === null || Array.isArray(params)) return
    const meta = params as Record<string, unknown>
    this.routerCapabilitiesMeta = meta
    if (this.initCapabilities === null) return
    this.applyRouterFlags(meta)
  }

  private applyRouterFlags(meta: unknown): void {
    const prevFullAccess = this.fullAccess
    this.fullAccess = this.agy && offersFullAccess(this.version, meta)
    this.codebuddyNoPersist = this.codebuddy && offersSessionFlag(meta, CODEBUDDY_NO_PERSIST_FLAG)
    this.agyAppDataDirRouting = this.agy && offersSessionArg(meta, AGY_APP_DATA_DIR_FLAG)
    if (this.initCapabilities !== null) {
      this.removal = hiddenRemoval(this.hooks.agentId, this.initCapabilities, this.version, meta)
    }
    if (this.agy && this.fullAccess !== prevFullAccess) {
      this.refreshAgyModeOffers()
    }
  }

  private refreshAgyModeOffers(): void {
    for (const [sessionId, access] of this.agyAccess) {
      if (access.switching !== null) continue
      if (!this.fullAccess && access.pending === FULL_ACCESS) {
        access.pending = null
      }
      const next = this.formatAgyConfig(access.config, access, this.pendingState(sessionId, access))
      access.config = next
      this.agySessionConfigs.set(sessionId, next)
      this.targets.get(sessionId)?.apply({
        patches: [{ op: 'session.update', changes: { config: next } }],
        effects: [],
      })
    }
  }

  // agy 的托管模式与完全访问切换。

  /** 按当前托管状态组装展示给 UI 的 agy 配置列表。 */
  private formatAgyConfig(
    config: readonly ConfigOption[],
    access: Pick<AgyAccess, 'full' | 'managedAuto'>,
    pending: PendingConfig | null = null,
  ): ConfigOption[] {
    return withAgyModes(config, {
      full: access.full,
      managedAuto: access.managedAuto,
      includeFull: this.fullAccess,
      pending,
    })
  }

  /** 计算当前会话在完全访问切换上的挂起/重启状态。 */
  private pendingState(sessionId: string, access: AgyAccess): PendingConfig | null {
    if (access.switching !== null) return { value: access.switching, wait: 'restarting' }
    if (access.pending !== null) {
      return {
        value: access.pending,
        wait: this.prompting.has(sessionId)
          ? 'turn'
          : this.runsCommands(sessionId)
            ? 'background'
            : 'restarting',
      }
    }
    return null
  }

  /**
   * 记录刚打开的 agy 会话状态，并按托管策略补齐 Auto 与完全访问模式选项。
   */
  private opened(
    sessionId: string,
    cwd: string,
    options: SessionOptions,
    config: ConfigOption[],
    full = false,
  ): ConfigOption[] {
    if (!options.hidden) this.kimiGoal?.onSessionOpened(sessionId, cwd)
    if (!this.agy) return config
    const rawMode = currentMode(config)
    const state = { full, managedAuto: false }
    const shown = this.formatAgyConfig(config, state)
    this.agyAccess.set(sessionId, {
      cwd,
      options,
      full,
      managedAuto: false,
      rawMode,
      config: shown,
      pending: null,
      switching: null,
      restarting: null,
    })
    this.agySessionConfigs.set(sessionId, shown)
    this.syncAgyWindowModel(sessionId, shown, false)
    return shown
  }

  /** 将 agy 或 Grok 上报的配置更新合并上托管权限模式，避免被底层默认值或局部更新覆盖。 */
  private withAccess(sessionId: string, out: MapperOutput, update?: SessionUpdate): MapperOutput {
    const grokAccess = this.grokAccess.get(sessionId)
    if (grokAccess && !grokAccess.nativeMode) {
      return this.withGrokAccess(sessionId, grokAccess, out, update)
    }
    const ompAccess = this.ompAccess.get(sessionId)
    if (ompAccess && !ompAccess.nativeMode) {
      return this.withOmpAccess(ompAccess, out, update)
    }
    const access = this.agyAccess.get(sessionId)
    if (!access) return out
    const pending = this.pendingState(sessionId, access)
    for (const patch of out.patches) {
      if (patch.op !== 'session.update' || !patch.changes.config) continue
      // 重启进程期间 agy 会在 session/resume 完成前推送 default 模式，保持重启前模式值与 restarting 提示。
      if (access.switching !== null) {
        const keptMode = currentMode(access.config)
        const preserved = mergePreservedConfig(access.config, patch.changes.config)
        const stabilized =
          keptMode !== null && !access.full ? withModeValue(preserved, keptMode) : preserved
        patch.changes.config = this.formatAgyConfig(stabilized, access, pending)
        continue
      }
      access.rawMode = currentMode(patch.changes.config) ?? access.rawMode
      access.config = this.formatAgyConfig(patch.changes.config, access, pending)
      patch.changes.config = access.config
      this.agySessionConfigs.set(sessionId, access.config)
      this.syncAgyWindowModel(sessionId, patch.changes.config, true)
    }
    return out
  }

  // Grok 的托管权限模式（经 `_x.ai/yolo_mode_changed` 与 `session/set_mode` 驱动）。

  /** 向 Grok 发送按会话隔离的权限模式扩展通知。 */
  private async notifyGrokPermissionMode(sessionId: string, mode: GrokMode): Promise<void> {
    await this.call(() =>
      this.connection.agent.notify(GROK_YOLO_NOTIFY_METHOD, grokYoloNotification(sessionId, mode)),
    )
  }

  /** 记录刚打开的 Grok 会话权限状态，补齐托管 `mode` 选项并同步服务端初始权限。 */
  private async openedGrok(
    sessionId: string,
    config: ConfigOption[],
    options: SessionOptions,
  ): Promise<ConfigOption[]> {
    if (!this.grok) return config
    if (hasNativeGrokFullMode(config)) {
      this.grokAccess.set(sessionId, {
        mode: GROK_DEFAULT_MODE,
        beforePlan: GROK_DEFAULT_MODE,
        switchingTo: null,
        nativeMode: true,
        config,
      })
      return config
    }
    const initialMode: GrokMode =
      options.fullAccess === true && !options.hidden ? GROK_FULL_ACCESS_MODE : GROK_DEFAULT_MODE
    const shown = withGrokMode(config, initialMode)
    this.grokAccess.set(sessionId, {
      mode: initialMode,
      beforePlan: initialMode,
      switchingTo: null,
      nativeMode: false,
      config: shown,
    })
    if (!options.hidden) {
      await this.notifyGrokPermissionMode(sessionId, initialMode)
    }
    return shown
  }

  /** 切换单个 Grok 会话的权限模式：无需重启，按会话精准联动 `session/set_mode` 与 `_x.ai/yolo_mode_changed`。 */
  private async switchGrokMode(
    sessionId: string,
    access: GrokAccess,
    target: GrokMode,
  ): Promise<ConfigOption[]> {
    const previous = access.mode
    if (target === GROK_PLAN_MODE) {
      if (previous !== GROK_PLAN_MODE) access.beforePlan = previous
      access.switchingTo = GROK_PLAN_MODE
      try {
        await this.notifyGrokPermissionMode(sessionId, GROK_PLAN_MODE)
        if (previous !== GROK_PLAN_MODE) {
          await this.setMode(sessionId, GROK_PLAN_MODE)
        }
        access.mode = GROK_PLAN_MODE
      } catch (error) {
        // 进入计划模式失败时回滚先前权限状态，避免服务端残留降权态。
        if (previous !== GROK_PLAN_MODE) {
          await this.notifyGrokPermissionMode(sessionId, previous).catch(() => {})
        }
        throw error
      } finally {
        access.switchingTo = null
      }
    } else if (previous === GROK_PLAN_MODE) {
      access.switchingTo = target
      try {
        await this.setMode(sessionId, GROK_DEFAULT_MODE)
        await this.notifyGrokPermissionMode(sessionId, target)
        access.mode = target
        access.beforePlan = target
      } finally {
        access.switchingTo = null
      }
    } else {
      await this.notifyGrokPermissionMode(sessionId, target)
      access.mode = target
      access.beforePlan = target
    }
    const base = this.targets.get(sessionId)?.context().thread.session.config ?? access.config
    access.config = withGrokMode(base.length > 0 ? base : access.config, access.mode)
    return access.config
  }

  /** 合并 Grok 推送的配置与模式更新：保留托管 `mode` 项并协调模型主动进出 Plan 模式。 */
  private withGrokAccess(
    sessionId: string,
    access: GrokAccess,
    out: MapperOutput,
    update?: SessionUpdate,
  ): MapperOutput {
    if (update?.sessionUpdate === 'current_mode_update' && access.switchingTo === null) {
      if (update.currentModeId === GROK_PLAN_MODE) {
        if (access.mode !== GROK_PLAN_MODE) access.beforePlan = access.mode
        access.mode = GROK_PLAN_MODE
      } else if (access.mode === GROK_PLAN_MODE) {
        access.mode = access.beforePlan
        if (access.mode === GROK_FULL_ACCESS_MODE || access.mode === GROK_AUTO_MODE) {
          void this.notifyGrokPermissionMode(sessionId, access.mode).catch(() => {})
        }
      }
    }
    const activeMode = access.switchingTo ?? access.mode
    for (const patch of out.patches) {
      if (patch.op !== 'session.update' || !patch.changes.config) continue
      access.config = withGrokMode(patch.changes.config, activeMode)
      patch.changes.config = access.config
    }
    return out
  }

  // Kettu-managed permission modes and form elicitations for OMP (`omp acp`).

  private async probeOmpFallbackConfig(cwd: string): Promise<{
    config: ConfigOption[]
    defaultModel: string | null
  }> {
    let createdId: string | null = null
    try {
      const res = await this.call(() =>
        this.connection.agent.request(methods.agent.session.new, {
          cwd,
          mcpServers: [],
        }),
      )
      createdId = res.sessionId
      const rawConfig = this.config(res.configOptions, res.modes, res._meta)
      const modelOption = rawConfig.find((option) => option.category === 'model')
      let defaultModel: string | null = null
      if (modelOption?.type === 'select') {
        if (typeof modelOption.value === 'string' && modelOption.value.trim() !== '') {
          defaultModel = modelOption.value.trim()
        } else {
          defaultModel = modelOption.choices?.[0]?.value?.trim() || null
        }
      }
      return { config: restoreOmpConfig(rawConfig), defaultModel }
    } catch {
      return { config: [], defaultModel: null }
    } finally {
      if (createdId && !this.isClosed) {
        await this.closeSession(createdId).catch(() => {})
      }
    }
  }

  private async recoverOmpModelRestore<T>(
    mode: 'load' | 'resume',
    sessionId: string,
    cwd: string,
    options: SessionOptions,
    missingModel: string,
    retry: () => Promise<T>,
  ): Promise<
    | { detached: false; response: T; modelFallback: NonNullable<SessionSetup['modelFallback']> }
    | { detached: true; setup: SessionSetup }
    | null
  > {
    const probe = await this.probeOmpFallbackConfig(cwd)
    const modelOption = probe.config.find((option) => option.category === 'model')
    const preferred = options.fallbackModel?.trim() || null
    let fallbackModel: string | null = null
    if (
      preferred &&
      preferred !== missingModel &&
      (!modelOption ||
        (modelOption.type === 'select' &&
          (modelOption.choices ?? []).some((choice) => choice.value === preferred)))
    ) {
      fallbackModel = preferred
    } else if (probe.defaultModel && probe.defaultModel !== missingModel) {
      fallbackModel = probe.defaultModel
    } else if (modelOption?.type === 'select') {
      fallbackModel =
        (modelOption.choices ?? []).find(
          (choice) => choice.value.trim() !== '' && choice.value !== missingModel,
        )?.value ?? null
    }

    const platform = this.hooks.platform ?? (process.platform as Platform)
    const located = await findOmpSessionFile({
      sessionId,
      cwd,
      env: this.hooks.env ?? process.env,
      home: this.hooks.home ?? os.homedir(),
      platform,
    })

    if (located && fallbackModel) {
      const appended = await appendOmpModelChange({
        file: located.file,
        root: located.root,
        sessionId: located.sessionId,
        model: fallbackModel,
        platform,
      })
      if (appended) {
        this.hooks.log(
          'warn',
          `OMP session ${sessionId}: could not restore deleted model ${missingModel}; retrying with ${fallbackModel}`,
        )
        try {
          const response = await retry()
          return {
            detached: false,
            response,
            modelFallback: { missingModel, fallbackModel },
          }
        } catch (retryError) {
          this.hooks.log(
            'warn',
            `OMP session ${sessionId}: retry after model fallback to ${fallbackModel} failed: ${(retryError as Error).message}`,
          )
        }
      }
    }

    if (
      options.allowDetachedModelFallback === false ||
      (mode !== 'load' && options.allowDetachedModelFallback !== true)
    ) {
      return null
    }

    if (mode === 'load' && located) {
      const target = this.targets.get(sessionId)
      if (target) {
        await replayOmpLocalHistory({
          file: located.file,
          root: located.root,
          sessionId: located.sessionId,
          cwd,
          platform,
          signal: options.signal,
          deliver: (build) => {
            const out = build(target.context())
            if (!out || (out.patches.length === 0 && out.effects.length === 0)) return false
            target.apply(out)
            return out.patches.length > 0
          },
        })
      }
    }

    this.hooks.log(
      'warn',
      `OMP session ${sessionId}: could not restore deleted model ${missingModel}; opening detached history`,
    )
    return {
      detached: true,
      setup: {
        config: probe.config,
        modelFallback: {
          missingModel,
          fallbackModel,
          detached: true,
        },
      },
    }
  }

  private async openedOmp(
    sessionId: string,
    cwd: string,
    config: ConfigOption[],
    options: SessionOptions,
  ): Promise<ConfigOption[]> {
    if (!this.omp) return config
    const supportsPlan = supportsOmpPlanMode(config)
    const grants = new OmpSessionGrants(this.hooks.platform)
    if (hasNativeOmpFullMode(config)) {
      this.ompAccess.set(sessionId, {
        mode: OMP_DEFAULT_MODE,
        beforePlan: OMP_AUTO_MODE,
        switchingTo: null,
        nativeMode: true,
        supportsPlan,
        enforced: options.enforcePermissions === true,
        cwd,
        grants,
        lastPlanMarkdown: null,
        config,
      })
      return config
    }
    const upstreamMode = currentMode(config)
    const initialMode: OmpMode =
      options.fullAccess === true && !options.hidden
        ? OMP_FULL_ACCESS_MODE
        : options.enforcePermissions === true
          ? OMP_DEFAULT_MODE
          : upstreamMode === OMP_PLAN_MODE && supportsPlan
            ? OMP_PLAN_MODE
            : DEFAULT_OMP_MODE
    if (!options.hidden && upstreamMode === OMP_PLAN_MODE && initialMode !== OMP_PLAN_MODE) {
      await this.requestSetMode(sessionId, OMP_DEFAULT_MODE).catch(() => {})
    }
    const shown = withOmpMode(config, initialMode, supportsPlan)
    const beforePlan: OmpBuildMode =
      initialMode === OMP_DEFAULT_MODE ? OMP_DEFAULT_MODE : OMP_AUTO_MODE
    this.ompAccess.set(sessionId, {
      mode: initialMode,
      beforePlan,
      switchingTo: null,
      nativeMode: false,
      supportsPlan,
      enforced: options.enforcePermissions === true,
      cwd,
      grants,
      lastPlanMarkdown: null,
      config: shown,
    })
    return shown
  }

  private async switchOmpMode(
    sessionId: string,
    access: OmpAccess,
    target: OmpMode,
  ): Promise<ConfigOption[]> {
    const previous = access.mode
    if (target === OMP_PLAN_MODE) {
      if (!access.supportsPlan) {
        throw new AgentRequestError('agent_error', 'Plan mode is not available in this OMP session')
      }
      if (previous === OMP_DEFAULT_MODE || previous === OMP_AUTO_MODE) {
        access.beforePlan = previous
      }
      access.switchingTo = OMP_PLAN_MODE
      try {
        if (previous !== OMP_PLAN_MODE) {
          await this.requestSetMode(sessionId, OMP_PLAN_MODE)
        }
        access.mode = OMP_PLAN_MODE
      } finally {
        access.switchingTo = null
      }
    } else if (previous === OMP_PLAN_MODE) {
      access.switchingTo = target
      try {
        await this.requestSetMode(sessionId, OMP_DEFAULT_MODE)
        access.mode = target
        access.lastPlanMarkdown = null
        if (target === OMP_DEFAULT_MODE || target === OMP_AUTO_MODE) {
          access.beforePlan = target
        }
      } finally {
        access.switchingTo = null
      }
    } else {
      access.mode = target
      if (target === OMP_DEFAULT_MODE || target === OMP_AUTO_MODE) {
        access.beforePlan = target
      }
    }
    const base = this.targets.get(sessionId)?.context().thread.session.config ?? access.config
    access.config = withOmpMode(
      base.length > 0 ? base : access.config,
      access.mode,
      access.supportsPlan,
    )
    return access.config
  }

  private withOmpAccess(
    access: OmpAccess,
    out: MapperOutput,
    update?: SessionUpdate,
  ): MapperOutput {
    if (update?.sessionUpdate === 'current_mode_update' && access.switchingTo === null) {
      if (update.currentModeId === OMP_PLAN_MODE) {
        if (access.mode === OMP_DEFAULT_MODE || access.mode === OMP_AUTO_MODE) {
          access.beforePlan = access.mode
        }
        access.mode = OMP_PLAN_MODE
      } else if (access.mode === OMP_PLAN_MODE) {
        access.mode = access.beforePlan
        access.lastPlanMarkdown = null
      }
    }
    const activeMode = access.switchingTo ?? access.mode
    for (const patch of out.patches) {
      if (patch.op !== 'session.update' || !patch.changes.config) continue
      access.config = withOmpMode(patch.changes.config, activeMode, access.supportsPlan)
      patch.changes.config = access.config
    }
    return out
  }

  private async handleOmpElicitation(
    sessionId: string,
    params: unknown,
    target: SessionTarget,
    signal: AbortSignal,
  ): Promise<CreateElicitationResponse | null> {
    const planPrompt = parseOmpPlanApproval(params)
    if (planPrompt) {
      const access = this.ompAccess.get(sessionId)
      const preferredMode: OmpBuildMode = access?.beforePlan ?? OMP_AUTO_MODE
      this.ompWait?.onCardStart(sessionId)
      try {
        const outcome = await promptOmpPlanApproval(planPrompt, {
          toolCallId: `omp-plan-${++this.ompElicitationSeq}`,
          planMarkdown: access?.lastPlanMarkdown ?? null,
          preferredMode,
          target,
          signal,
        })
        if (outcome.approvedMode !== null && access && !access.nativeMode) {
          access.mode = outcome.approvedMode
          access.beforePlan = outcome.approvedMode
          access.lastPlanMarkdown = null
          const base = target.context().thread.session.config
          access.config = withOmpMode(
            base.length > 0 ? base : access.config,
            access.mode,
            access.supportsPlan,
          )
          target.apply({
            patches: [{ op: 'session.update', changes: { config: access.config } }],
            effects: [],
          })
        } else if (outcome.approvedMode === null && outcome.note) {
          // OMP's Refine plan elicitation carries no free-text field; steer the user's revision
          // note into the active turn so OMP refines the plan with their exact feedback.
          const note = outcome.note
          queueMicrotask(() => {
            void this.steer(sessionId, [{ type: 'text', text: note }]).catch(() => {})
          })
        }
        return outcome.response
      } finally {
        this.ompWait?.onCardEnd(sessionId)
      }
    }
    this.ompWait?.onCardStart(sessionId)
    try {
      return await askOmpInCard(params, {
        toolCallId: `omp-elicit-${++this.ompElicitationSeq}`,
        target,
        signal,
        agentName: this.hooks.name,
      })
    } finally {
      this.ompWait?.onCardEnd(sessionId)
    }
  }

  private windowStateOf(sessionId: string) {
    let win = this.agyWindows.get(sessionId)
    if (!win) {
      win = {
        model: null,
        acpSize: null,
        effectiveSize: null,
        minGenIdx: null,
        knownMaxGenIdx: null,
        modelSwitchSeq: 0,
        maxGenPromise: null,
      }
      this.agyWindows.set(sessionId, win)
    }
    return win
  }

  private syncAgyWindowModel(
    sessionId: string,
    config: readonly ConfigOption[],
    onChange: boolean,
  ): Promise<void> | null {
    if (!this.agy) return null
    const modelOption = config.find((o) => o.category === 'model')
    const nextModel =
      typeof modelOption?.value === 'string' && modelOption.value !== '' ? modelOption.value : null
    const win = this.windowStateOf(sessionId)
    if (!onChange) {
      if (nextModel !== null && win.model === null) win.model = nextModel
      return win.maxGenPromise
    }
    if (nextModel !== null && win.model !== null && nextModel !== win.model) {
      win.model = nextModel
      win.effectiveSize = null
      win.acpSize = null
      const switchToken = ++win.modelSwitchSeq
      const promise = (async () => {
        const appDataDir =
          this.agyAppDataDirOf(sessionId) ??
          (this.hooks.agyAppDataDir
            ? await this.hooks.agyAppDataDir(sessionId)
            : await resolveAgyAppDataDir(sessionId, this.hooks.home)) ??
          DEFAULT_AGY_APP_DATA_DIR
        const maxIdx = await readAgyMaxGenIdx(sessionId, this.hooks.home, appDataDir)
        if (win.modelSwitchSeq !== switchToken) return
        const latestKnown =
          win.knownMaxGenIdx !== null && maxIdx !== null
            ? Math.max(win.knownMaxGenIdx, maxIdx)
            : (maxIdx ?? win.knownMaxGenIdx)
        if (latestKnown !== null) {
          win.knownMaxGenIdx = latestKnown
          win.minGenIdx = latestKnown + 1
        } else {
          win.minGenIdx = 0
        }
      })().finally(() => {
        if (win.maxGenPromise === promise) win.maxGenPromise = null
      })
      win.maxGenPromise = promise
    } else if (nextModel !== null && win.model === null) {
      win.model = nextModel
    }
    return win.maxGenPromise
  }

  /** Returns the richest known config for an agy session across connection and target state. */
  private knownAgyConfig(sessionId: string, access: AgyAccess): ConfigOption[] {
    const targetConfig = this.targets.get(sessionId)?.context().thread.session.config ?? []
    return mergePreservedConfig(targetConfig, access.config)
  }

  /**
   * 处理支持完全访问的 agy 会话模式切换：空闲时立即重启进程，有回合或后台任务时挂起并返回待切换状态。
   */
  private async switchAccess(
    sessionId: string,
    access: AgyAccess,
    mode: string,
  ): Promise<ConfigOption[] | null> {
    const full = mode === FULL_ACCESS
    if (full === access.full) {
      const hadPending = access.pending !== null
      access.pending = null
      if (full) {
        access.config = this.formatAgyConfig(this.knownAgyConfig(sessionId, access), access)
        return access.config
      }
      // 取消之前挂起的完全访问切换（重新选中当前已生效模式）时直接清掉 pending，无需再发 RPC。
      if (hadPending && currentMode(access.config) === mode) {
        access.config = this.formatAgyConfig(this.knownAgyConfig(sessionId, access), access)
        return access.config
      }
      return null
    }
    // 重启会中断当前回合以及跨回合运行的后台命令或子智能体，挂起并向界面同步等待原因。
    if (this.prompting.has(sessionId) || this.runsCommands(sessionId)) {
      access.pending = mode
      access.config = this.formatAgyConfig(
        this.knownAgyConfig(sessionId, access),
        access,
        this.pendingState(sessionId, access),
      )
      return access.config
    }
    access.pending = null
    return this.restartAgy(sessionId, access, full, mode)
  }

  /**
   * 同步在会话配置队列（及无前序阻塞时的重启态）占位后异步执行挂起的 agy 完全访问切换，
   * 确保不阻塞当前回合结束与取消收敛，同时兜底捕获异常防止产生 unhandledRejection。
   */
  private triggerSwitchPending(sessionId: string, options: { aborted?: boolean } = {}): boolean {
    if (!this.agyAccess.get(sessionId)?.pending) return false
    void this.switchPending(sessionId, options).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      this.hooks.log(
        'warn',
        `Unexpected error during background agy access switch for ${sessionId}: ${message}`,
      )
    })
    return true
  }

  /**
   * Executes a pending full-access switch once turns and background work finish, serialized behind
   * any in-flight config mutation so restarts snapshot settled config.
   */
  private async switchPending(
    sessionId: string,
    options: { aborted?: boolean } = {},
  ): Promise<void> {
    if (!this.agyAccess.get(sessionId)?.pending) return
    await this.serializeConfig(sessionId, async () => {
      const access = this.agyAccess.get(sessionId)
      const mode = access?.pending
      if (!access || !mode) return
      if (this.isClosed || this.unregistered.has(sessionId)) {
        access.pending = null
        return
      }
      if (this.prompting.has(sessionId) || this.runsCommands(sessionId)) {
        // When a turn was aborted and persistent background work still blocks restart, clear the
        // pending switch instead of stranding the session in an indefinite wait state.
        if (options.aborted && !this.prompting.has(sessionId)) {
          access.pending = null
          access.config = this.formatAgyConfig(this.knownAgyConfig(sessionId, access), access)
          reportAgyPendingSwitchCancelled(
            this.targets.get(sessionId),
            access.config,
            sessionId,
            mode,
            this.hooks.log,
          )
          return
        }
        const next = this.pendingState(sessionId, access)
        const prev = access.config.find((option) => option.id === MODE_OPTION)?.pending
        if (next && (prev?.wait !== next.wait || prev?.value !== next.value)) {
          access.config = this.formatAgyConfig(access.config, access, next)
          this.targets.get(sessionId)?.apply({
            patches: [{ op: 'session.update', changes: { config: access.config } }],
            effects: [],
          })
        }
        return
      }
      access.pending = null
      const full = mode === FULL_ACCESS
      if (full === access.full || this.isClosed || this.unregistered.has(sessionId)) return
      try {
        const config = await this.restartAgy(sessionId, access, full, mode)
        this.targets.get(sessionId)?.apply({
          patches: [{ op: 'session.update', changes: { config } }],
          effects: [],
        })
      } catch (error) {
        reportAgySwitchFailed(
          this.targets.get(sessionId),
          access.config,
          sessionId,
          mode,
          full,
          error,
          this.hooks.log,
        )
      }
    })
  }

  /**
   * Restarts the agy process to enter or leave full access while preserving other config options,
   * reporting restarting state in the meantime and rolling back on failure.
   */
  private async restartAgy(
    sessionId: string,
    access: AgyAccess,
    full: boolean,
    mode: string,
  ): Promise<ConfigOption[]> {
    const before = {
      full: access.full,
      managedAuto: access.managedAuto,
      rawMode: access.rawMode,
      config: this.formatAgyConfig(this.knownAgyConfig(sessionId, access), access),
    }
    const was = currentMode(before.config)
    access.switching = mode
    this.targets.get(sessionId)?.apply({
      patches: [
        {
          op: 'session.update',
          changes: {
            config: this.formatAgyConfig(before.config, before, {
              value: mode,
              wait: 'restarting',
            }),
          },
        },
      ],
      effects: [],
    })
    const switchStartedAt = Date.now()
    const run = this.resumeAgy(sessionId, access, full, mode, before.config)
      .then((config) => {
        access.switching = null
        return config
      })
      .catch(async (error: unknown) => {
        if (
          this.unregistered.has(sessionId) ||
          this.agyAccess.get(sessionId) !== access ||
          this.isClosed
        ) {
          access.switching = null
          throw await this.toAsyncError(error, switchStartedAt)
        }
        let recovered = false
        try {
          access.config = await this.resumeAgy(
            sessionId,
            access,
            before.full,
            was === null || was === FULL_ACCESS ? HELD_MODE : was,
            before.config,
          )
          recovered = true
        } catch {
          access.full = before.full
          access.managedAuto = before.managedAuto
          access.rawMode = before.rawMode
          access.config = this.formatAgyConfig(before.config, before)
        } finally {
          access.switching = null
        }
        this.targets.get(sessionId)?.apply({
          patches: [{ op: 'session.update', changes: { config: access.config } }],
          effects: [],
        })
        const failed = await this.toAsyncError(error, switchStartedAt)
        if (!recovered) {
          // 主切换与回滚重启均失败时，路由器中该会话子进程已终止，附带失联标记让上层释放连接以便下次自动重连。
          const baseData =
            typeof failed.data === 'object' && failed.data !== null && !Array.isArray(failed.data)
              ? (failed.data as Record<string, unknown>)
              : {}
          throw new AgentRequestError(failed.kind, failed.message, failed.code, {
            ...baseData,
            [AGY_PROCESS_LOST_KEY]: true,
          })
        }
        throw failed
      })
    const restarting = run.then(
      () => {},
      () => {},
    )
    access.restarting = restarting
    try {
      return await run
    } finally {
      if (access.restarting === restarting) access.restarting = null
    }
  }

  /**
   * Re-attaches an Antigravity session cleanly (`session/resume` or muted `session/load` with
   * fresh `mcpServers`) after an unexpected internal server restart so dynamically injected MCP
   * servers (such as `kettu`) are remounted before the next prompt runs.
   */
  private async reattachAgyAfterServerRestart(
    sessionId: string,
    isAborted?: () => boolean,
  ): Promise<void> {
    if (!this.agy || !this.agyRestart.needsReattach(sessionId) || this.isClosed) return
    await this.serializeConfig(sessionId, async () => {
      if (
        !this.agyRestart.needsReattach(sessionId) ||
        this.isClosed ||
        this.unregistered.has(sessionId) ||
        isAborted?.()
      ) {
        return
      }
      const access = this.agyAccess.get(sessionId)
      if (!access || (!this.canResumeSession && !this.canLoadSession)) {
        this.agyRestart.clearReattach(sessionId)
        return
      }
      const beforeConfig = this.formatAgyConfig(this.knownAgyConfig(sessionId, access), access)
      const mode = access.full ? FULL_ACCESS : access.managedAuto ? AUTO_MODE : access.rawMode
      this.hooks.log(
        'warn',
        `agy session ${sessionId}: server restarted; re-attaching session before next turn to remount MCP servers`,
      )
      const startedAt = Date.now()
      try {
        const config = await this.resumeAgy(sessionId, access, access.full, mode, beforeConfig)
        this.targets.get(sessionId)?.apply({
          patches: [{ op: 'session.update', changes: { config } }],
          effects: [],
        })
      } catch (error) {
        throw await this.toAsyncError(error, startedAt)
      }
    })
  }

  private async resumeAgy(
    sessionId: string,
    access: AgyAccess,
    full: boolean,
    mode: string | null,
    values: readonly ConfigOption[],
  ): Promise<ConfigOption[]> {
    const meta = this.mergeMeta(
      this.meta(access.options),
      await this.agySessionArgsMeta(sessionId, true),
      full ? { [SESSION_FLAG_META]: true } : undefined,
    )
    const beforeRawMode = access.rawMode
    this.agyRestart.armCleanResume(sessionId)
    const sendResume = () =>
      this.connection.agent.request(methods.agent.session.resume, {
        sessionId,
        cwd: access.cwd,
        ...this.extraDirectories(access.options),
        mcpServers: mcpServers(access.options.mcpServers),
        ...(meta ? { _meta: meta } : {}),
      })
    const sendLoad = () =>
      this.connection.agent.request(methods.agent.session.load, {
        sessionId,
        cwd: access.cwd,
        ...this.extraDirectories(access.options),
        mcpServers: mcpServers(access.options.mcpServers),
        ...(meta ? { _meta: meta } : {}),
      })
    const runMutedLoad = async () => {
      const wasMuted = this.muted.has(sessionId)
      if (!wasMuted) this.muted.add(sessionId)
      try {
        return await sendLoad()
      } finally {
        if (!wasMuted) this.muted.delete(sessionId)
        this.finishAgySuggestion(sessionId, this.targets.get(sessionId), 'replay')
      }
    }
    let response: Awaited<ReturnType<typeof sendResume>> | Awaited<ReturnType<typeof sendLoad>>
    try {
      response =
        !this.canResumeSession && this.canLoadSession
          ? await runMutedLoad()
          : await runAgyResumeOrMutedLoad({
              sessionId,
              muted: this.muted,
              resume: sendResume,
              load: sendLoad,
              onFallback: () =>
                this.hooks.log(
                  'warn',
                  `agy session ${sessionId}: session/resume requested session/load fallback during re-attach`,
                ),
              onLoadFinally: () =>
                this.finishAgySuggestion(sessionId, this.targets.get(sessionId), 'replay'),
            })
    } catch (error) {
      this.clearAgyCleanResume(sessionId)
      throw error
    }
    this.agyRestart.clearReattach(sessionId)
    // If Kettu detached or closed this session while session/resume was in flight, tear down the
    // newly spawned child instead of leaving an orphaned process behind.
    if (this.unregistered.has(sessionId) || this.agyAccess.get(sessionId) !== access) {
      this.clearAgyCleanResume(sessionId)
      if (!this.isClosed) {
        void this.connection.agent
          .request(methods.agent.session.close, { sessionId })
          .catch(() => {})
      }
      throw new AgentRequestError('closed', 'The session was closed')
    }
    const managedAuto = !full && mode === AUTO_MODE
    access.full = full
    access.managedAuto = managedAuto
    this.clearLoadedSubagentsOf(sessionId)
    await this.subagents?.reconcileRestarted(sessionId)
    this.readPlan(response._meta)
    this.recordSessionProcess(sessionId, response._meta)
    this.allowWithoutAsking(sessionId, access.options)
    let config = this.config(response.configOptions, response.modes)
    const omitted = restoreOrder(values)
      .filter((option) => !config.some((candidate) => candidate.id === option.id))
      .map((option) => option.id)
    if (omitted.length > 0) {
      this.hooks.log(
        'warn',
        `agy session ${sessionId} resume omitted config options (${omitted.join(', ')}); attempting restore`,
      )
    }
    for (const option of restoreOrder(values)) {
      if (!needsRestore(config, option)) continue
      try {
        const updated = await this.requestConfig(sessionId, option.id, option.value)
        config = mergePreservedConfig(config, updated)
      } catch (error) {
        this.hooks.log(
          'warn',
          `agy session ${sessionId} kept ${option.id} after a restart: ${(error as Error).message}`,
        )
      }
    }
    config = await this.ensureAgyModelForSession(sessionId, config, {
      applyRemote: true,
      preferredModel: agyModelOptionOf(values)?.value,
    })
    const wanted = full || managedAuto ? HELD_MODE : mode
    if (wanted !== null && currentMode(config) !== wanted) {
      const modeMissing = currentMode(config) === null
      try {
        const updated = await this.requestConfig(sessionId, MODE_OPTION, wanted)
        config = mergePreservedConfig(config, updated)
      } catch (error) {
        if (!(modeMissing && wanted === HELD_MODE && beforeRawMode === HELD_MODE)) {
          throw error
        }
        this.hooks.log(
          'warn',
          `agy session ${sessionId} resume omitted mode option and refused ${wanted}: ${(error as Error).message}`,
        )
      }
    }
    const hadMode = currentMode(config) !== null
    config = mergePreservedConfig(values, config)
    if (!hadMode && wanted !== null) {
      config = withModeValue(config, wanted)
    }
    access.rawMode = currentMode(config) ?? wanted
    access.config = this.formatAgyConfig(config, access)
    this.agySessionConfigs.set(sessionId, access.config)
    this.syncAgyWindowModel(sessionId, access.config, true)
    return access.config
  }

  async authenticate(methodId: string, client?: SignInClient): Promise<void> {
    const options = client
      ? { cancellationSignal: client.signal, stopWaitingOnCancel: true }
      : undefined
    const request = (meta?: Record<string, unknown>) =>
      this.call(() =>
        this.connection.agent.request(
          methods.agent.authenticate,
          meta ? { methodId, _meta: meta } : { methodId },
          options,
        ),
      )
    this.signIn = client ?? null
    try {
      if (methodId !== DELEGATED_SIGN_IN || !client) {
        this.readPlan((await request())._meta)
        return
      }
      // Mistral Vibe: `start` answers with the page and an attempt; `complete` waits for the
      // browser to finish it.
      const started = delegatedSignInStart(await request({ action: 'start' }))
      if (!started) throw new AgentRequestError('agent_error', t('agent.noSignInPage'))
      client.openLink(started.url)
      await request({ action: 'complete', attemptId: started.attemptId })
    } finally {
      if (this.signIn === client) this.signIn = null
      for (const [id, signIn] of this.signInRequests) {
        if (signIn === client) this.signInRequests.delete(id)
      }
    }
  }

  async readAuthStatus(): Promise<void> {
    const response = await this.call(() =>
      this.connection.agent.request(methods.agent.auth.status, {}),
    )
    const status = mapReportedAuthStatus(response)
    if (!status) {
      this.hooks.ignored(null, 'auth/status with an unknown shape')
      return
    }
    this.hooks.authState?.(status.state)
    if (status.account) this.hooks.account(status.account)
  }

  /**
   * Google Antigravity names its plan in the `_meta` of its sign-in's and sessions' answers while
   * signed in with Google, and none on an API key or a cloud project; the plan's id shows which
   * Google sign-in it is.
   */
  private readPlan(meta: unknown): void {
    if (this.hooks.agentId !== 'antigravity') return
    if (this.version === null || compareVersions(this.version, ANTIGRAVITY_TIER_VERSION) < 0) return
    const plan = antigravityTier(meta)
    const tier = antigravityTierMultiple(meta)
    if (plan) {
      this.hooks.account({
        kind: 'account',
        label: plan,
        email: null,
        ...(tier ? { tier } : {}),
      })
    }
    this.hooks.signInShown?.(plan ? antigravityTierSignIn(meta) : null)
  }

  async logout(): Promise<void> {
    await this.call(() => this.connection.agent.request(methods.agent.logout, {}))
  }

  /** Sends a vendor-specific ACP extension request on this connection. */
  async request<T>(method: string, params?: unknown): Promise<T> {
    return this.call(() => this.connection.agent.request(method, params ?? {})) as Promise<T>
  }

  get hiddenSessions(): boolean {
    if (this.removal === 'close-and-clean') return this.agyCleaner !== null
    return promptsHidden(this.removal)
  }

  get unpromptedSessions(): boolean {
    return this.removal !== null
  }

  /** agy asks for every MCP tool, and Kettu answers for those it allows; other agents ask the user. */
  get allowsKettuTools(): boolean {
    return this.agy
  }

  async removeHidden(sessionId: string, log: (message: string) => void): Promise<void> {
    const removal = this.removal
    const needsAgyClean = removal === 'close-and-clean' && this.agyDirtyHidden.has(sessionId)
    this.unregister(sessionId)
    this.unprompted.delete(sessionId)
    if (!removal) return
    const failed = (error: unknown): void => {
      if (!this.isClosed) log((error as Error).message)
    }
    if (needsAgyClean) {
      await this.closeSession(sessionId, { waitExit: true }).catch(failed)
      if (this.agyCleaner) {
        await this.agyCleaner(sessionId).catch(failed)
      }
      return
    }
    if (closesHidden(removal)) {
      await this.closeSession(sessionId).catch(failed)
      if (removal === 'close-unprompted-file') {
        await removeUnpromptedOmpSession(sessionId, this.hooks).catch(failed)
      }
      return
    }
    await this.deleteSession(sessionId).catch(failed)
    for (const delay of removal === 'delete-again' ? DELETE_AGAIN_MS : []) {
      setTimeout(() => void this.deleteSession(sessionId).catch(failed), delay).unref()
    }
  }
}

/** Cache lifetime for disk-scanned agy skill names before re-scanning for newly installed plugins. */
const AGY_SKILL_SCAN_TTL_MS = 30_000
/** Upper bound for awaiting a local agy disk skill scan before falling back to async re-tagging. */
const AGY_SKILL_AWAIT_MS = 2_000

function sameStringSet(a: ReadonlySet<string> | undefined, b: ReadonlySet<string>): boolean {
  if (!a || a.size !== b.size) return false
  for (const item of b) {
    if (!a.has(item)) return false
  }
  return true
}

/** 返回将 `mode` 选项值覆盖为 `mode` 后的配置副本。 */
function withModeValue(config: readonly ConfigOption[], mode: string): ConfigOption[] {
  return config.map((option) =>
    option.id === MODE_OPTION && option.type === 'select' ? { ...option, value: mode } : option,
  )
}

/** The `sessionUpdate` of a `session/update` notification the SDK does not know, or null. */
function unknownVariant(message: AnyMessage): string | null {
  if (!('method' in message) || message.method !== 'session/update' || 'id' in message) return null
  const params = message.params as { update?: { sessionUpdate?: unknown } } | undefined
  const variant = params?.update?.sessionUpdate
  if (typeof variant !== 'string') return null
  return KNOWN_UPDATES.has(variant) ? null : variant
}
