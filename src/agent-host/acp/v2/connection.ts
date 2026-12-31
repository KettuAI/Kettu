// One ACP v2 connection to an agent process, through the official SDK's experimental v2 API.
//
// In ACP v2, `session/prompt` returns `{ messageId }` as soon as the user message is inserted;
// foreground progress, completion, stop reasons and post-insertion errors arrive asynchronously
// via `state_update` notifications. This class bridges that state machine onto Kettu's neutral
// `AgentConnection` contract.

import { randomUUID } from 'node:crypto'
import os from 'node:os'
import { Readable, Writable } from 'node:stream'
import type { ToolCallUpdate as V1ToolCallUpdate } from '@agentclientprotocol/sdk/unstable'
import {
  client,
  ContentBlock,
  IdleStateUpdate,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  RequestPermissionSubject,
  SessionUpdate,
  StateUpdate,
  type AnyMessage,
  type AvailableCommand,
  type ClientConnection,
  type InitializeResponse,
  type Stream,
} from '@agentclientprotocol/sdk/experimental/v2/unstable'
import { isFullAccessMode } from '@shared/agents'
import { clampConfigThoughtLevel } from '@shared/effort'
import { isTransientOrProxyNetworkError } from '../../proxy-health'
import {
  harnessOf,
  parseAgyInlineWarning,
  type AgentId,
  type BackgroundTaskView,
  type ConfigOption,
  type SlashCommand,
  type TokenTotals,
} from '@shared/thread'
import {
  AgentRequestError,
  optionAnswer,
  SideQuestionUnsupported,
  UnsupportedQuestionError,
  type AgentConnection,
  type AgentInit,
  type CollectedTurn,
  type CollectOptions,
  type ForkPoint,
  type ListedSession,
  type ModelTokens,
  type OpenedSession,
  type PermissionAnswer,
  type PermissionRequest,
  type PromptBlock,
  type PromptResult,
  ForkSubagentUnsupportedError,
  RewindPointMissingError,
  RewindUnsupportedError,
  type RewindPoint,
  type RewoundSession,
  type SessionOptions,
  type SessionSetup,
  type SessionTarget,
  type SignInClient,
} from '../../connection'
import {
  AGY_FILE_TOKEN_ENV,
  detectAgyRecentAcpTransientNetworkError,
  isAgyExplicitAuthRejection,
  isAgyTokenRefreshFailure,
  isAgyTransientNetworkError,
} from '../../antigravity-token'
import type { AgentTransport } from '../../driver'
import { getEnv } from '../../find-command'
import { t } from '../../i18n'
import { normalizeLocalPath } from '../../paths'
import type { ProcessId } from '../../process-tree'
import {
  addEntry,
  addTokenTotals,
  findMessageEntryId,
  findToolEntryId,
  hasToolContent,
  isStopReason,
  mergeConfig,
  previewContext,
  type MapperOutput,
} from '../../session-updates'
import { AcpMetrics } from '../acp-metrics'
import type { Platform } from '@shared/platform'
import {
  HELD_MODE,
  mergePreservedConfig,
  offersFullAccess,
  ROUTER_CAPABILITIES_NOTIFICATION,
  SESSION_FLAG_META,
} from '../agy-access'
import {
  agyModelOptionOf,
  hasEmptyAgyModelTable,
  isAgyModelOptionId,
  isAgyPoisonedModelError,
  isValidAgyModelId,
  pickFallbackAgyModel,
  sanitizeAgyModelChoices,
  withAgyModelValue,
} from '../agy-model'
import { AgyUserAskRules } from '../agy-auto-policy'
import {
  AgyRestartState,
  matchesAgyV2ServerRestartUpdate,
  runAgyV2RestartReattach,
} from '../agy-server-restart'
import {
  agyDirectCli,
  createAgySessionCleaner,
  WAIT_EXIT_META,
  type AgySessionCleaner,
} from '../agy-clean'
import {
  AgyReplayCompactionState,
  createAgyCompactionOutput,
  pendingCompactionUsagePatches,
} from '../agy-compact'
import { readAgyMcpState } from '../../sessions/mcp-bridge-fallback'
import { agySkillCommandNames, scanAgySkillsOnDisk } from '../agy-context'
import {
  AGY_FORK_MIN_VERSION,
  acpDeclaresForkAtMessage,
  isAgyForkInvalidPointError,
  isAgyForkSubagentUnsupportedError,
  isAgyForkUnsupportedError,
} from '../agy-fork'
import {
  agyInlineMediaBudgetErrorText,
  formatAgyInlineMediaBudgetError,
  isAgyInlineMediaBudgetError,
  rewriteAgyMediaBudgetNotice,
} from '../agy-media-budget'
import { agyStore, agyStoreFile, agyStoreFileInGeminiDir } from '../agy-subagents'
import { AgyStreamRetryWatcher, type ModelRetryEffect } from '../agy-stream-retry'
import {
  AgySystemMessageStripper,
  reportAgyStrippedTurn,
  stripAgySystemMessage,
} from '../agy-system-message'
import {
  fromAgy,
  mcpServerNames,
  permissionMcpTool,
  resolveAgyMcpIdentity,
  titledMcpTool,
  unwrapAgyMcpTool,
} from '../agy-tools'
import { addModels } from '../agy-steering'
import {
  AGY_APP_DATA_DIR_FLAG,
  DEFAULT_AGY_APP_DATA_DIR,
  isSafeAgyAppDataDir,
  listAgySessionsAcrossStores,
  offersSessionArg,
  resolveAgyAppDataDir,
  SESSION_ARGS_META,
} from '../agy-store'
import {
  CODEBUDDY_CLIENT_META,
  codebuddyCallSpeed,
  codebuddyModelSelection,
  isCodebuddyModelDependentOption,
  type CodebuddyInitialModel,
  type CodebuddyModelSyncResult,
} from '../codebuddy-tools'
import {
  CURSOR_PARAMETERIZED_MODEL_PICKER_META,
  encodeCursorConfigValue,
  normalizeCursorConfig,
  type CursorBooleanSelectEncoding,
} from '../cursor-config'
import { runWithCursorWorkspaceTrust } from '../cursor-trust'
import { resolveCrowMcpSessionError } from '../crow-mcp'
import { nameDevinModels } from '../devin-models'
import { forkPointMeta, forksAtMessage } from '../fork-point'
import { initModelConfig } from '../init-models'
import {
  describeHiddenDeniedTool,
  hiddenPermissionRecoveryPrompt,
  resolveHiddenPermission,
} from '../hidden-permission'
import {
  CODEBUDDY_NO_PERSIST_FLAG,
  DELETE_AGAIN_MS,
  hiddenRemoval,
  offersSessionFlag,
  promptsHidden,
  sessionMeta,
  type Removal,
} from '../hidden-sessions'
import {
  GOOSE_SESSION_UPDATE,
  gooseCallUsage,
  mapAuthStatus,
  mapModelUsage,
  mapReportedAuthStatus,
  mapTokenTotals,
} from '../mapper'
import {
  AGY_ELICITATION,
  askInCard,
  asksQuestions,
  describeAgyForm,
  OpenAsks,
} from '../agy-questions'
import { DroidSessionConfig } from '../droid-config'
import { DROID_ELICITATION, handleDroidElicitation } from '../droid-questions'
import { OMP_AUTO_MODE } from '../omp-access'
import {
  OMP_ELICITATION,
  askOmpInCard,
  describeOmpForm,
  parseOmpPlanApproval,
  promptOmpPlanApproval,
} from '../omp-elicitation'
import { ownTitles } from '../own-titles'
import { applyOpenedProviderModel } from '../provider-model'
import { formatRpcErrorMessage } from '../rpc-error'
import { DELEGATED_SIGN_IN, delegatedSignInStart, requestUrlElicitation } from '../sign-in'
import type { AcpHooks, AcpTransport } from '../connection'
import {
  mapV2AuthMethod,
  mapV2Commands,
  mapV2Config,
  mapV2PermissionOptions,
  mapV2PermissionRequest,
  mapV2SessionUpdate,
  mapV2TokenTotals,
} from './mapper'
import { V2TerminalTracker } from './terminals'
import { v2ContentBlocks, v2McpServers } from './wire'
export { v2McpServers }

const AUTH_REQUIRED = -32000
const PENDING_SESSIONS = 32
const PENDING_UPDATES = 2_000
const PENDING_TTL_MS = 60_000
const CLOSED_SESSIONS = 256

const V2_CLIENT_CAPABILITIES = {
  auth: { terminal: {} },
  elicitation: { url: {} },
  session: { promptSuggestions: {} },
  _meta: { [DELEGATED_SIGN_IN]: true },
}

const V2_AGY_CLIENT_CAPABILITIES = {
  ...V2_CLIENT_CAPABILITIES,
  elicitation: AGY_ELICITATION,
}

const V2_OMP_CLIENT_CAPABILITIES = {
  ...V2_CLIENT_CAPABILITIES,
  elicitation: OMP_ELICITATION,
}

const V2_DROID_CLIENT_CAPABILITIES = {
  ...V2_CLIENT_CAPABILITIES,
  elicitation: DROID_ELICITATION,
}

const V2_GOOSE_CLIENT_CAPABILITIES = {
  ...V2_CLIENT_CAPABILITIES,
  _meta: { ...V2_CLIENT_CAPABILITIES._meta, goose: { customNotifications: true } },
}

const V2_CURSOR_CLIENT_CAPABILITIES = {
  ...V2_CLIENT_CAPABILITIES,
  _meta: {
    ...V2_CLIENT_CAPABILITIES._meta,
    [CURSOR_PARAMETERIZED_MODEL_PICKER_META]: true,
  },
}

const V2_CODEBUDDY_CLIENT_CAPABILITIES = {
  ...V2_CLIENT_CAPABILITIES,
  _meta: { ...V2_CLIENT_CAPABILITIES._meta, ...CODEBUDDY_CLIENT_META },
}

/** Client capabilities advertised during an ACP v2 `initialize` handshake for `agentId`. */
export function v2ClientCapabilities(agentId?: AgentId): Record<string, unknown> {
  const harness = agentId ? harnessOf(agentId) : undefined
  if (harness === 'antigravity') return V2_AGY_CLIENT_CAPABILITIES
  if (harness === 'omp') return V2_OMP_CLIENT_CAPABILITIES
  if (harness === 'droid') return V2_DROID_CLIENT_CAPABILITIES
  if (harness === 'goose') return V2_GOOSE_CLIENT_CAPABILITIES
  if (harness === 'cursor') return V2_CURSOR_CLIENT_CAPABILITIES
  if (harness === 'codebuddy') return V2_CODEBUDDY_CLIENT_CAPABILITIES
  return V2_CLIENT_CAPABILITIES
}

type IdleOutcome =
  { kind: 'ok'; result: PromptResult } | { kind: 'error'; error: AgentRequestError }

/** Quiet time after which an idle that repeats the pre-prompt state ends the turn anyway. */
const REPEATED_IDLE_QUIET_MS = 2_000

/** The longer quiet time once output followed an idle, since the turn may still be working. */
const ACTIVITY_AFTER_IDLE_QUIET_MS = 15_000

interface DeferredIdle {
  update: IdleStateUpdate & { state: 'idle' }
  receivedAt: number
  /** Whether foreground progress preceded it, so later updates can only be trailing ones. */
  afterProgress: boolean
  /** How long the session must stay quiet before it ends the turn; 0 ends it at once. */
  quietMs: number
}

interface PendingPrompt {
  cancelled: boolean
  settled: boolean
  cancel(): void
  reject(error: unknown): void
}

interface ActivePrompt {
  /** The session's prompt count, which tells this turn's tool calls from earlier ones. */
  turn: number
  accepted: boolean
  sawActive: boolean
  sawActivity: boolean
  cancelRequested: boolean
  prePromptIdleSignature: string | null
  deferredIdle: DeferredIdle | null
  settleTimer: ReturnType<typeof setTimeout> | undefined
  resolve(result: PromptResult): void
  reject(error: unknown): void
}

interface ReplayState {
  expected: boolean
  sawComplete: boolean
}

interface SessionRunState {
  state: 'idle' | 'running' | 'requires_action' | 'unknown'
  pendingPrompt: PendingPrompt | null
  activePrompt: ActivePrompt | null
  agentTurnActive: boolean
  agentTurnStartedAt: number | null
  /** Prompts sent in this session so far. */
  turn: number
  /** Canonical completion signature of the last observed non-bare idle snapshot. */
  lastIdleSignature: string | null
  /** Tool call IDs listed in the latest `state_update` that reported background work. */
  backgroundToolCalls: Set<string>
  /** The turn each tool call first appeared in, replayed history included. */
  toolCallTurns: Map<string, number>
  /** Message IDs submitted by Kettu in the current live session, to avoid duplicate user rows. */
  echoedUserMessages: Set<string>
  /** Commands received in `session/new` / `session/resume` before `register` ran. */
  setupCommands: SlashCommand[] | null
  /** Tool calls currently advertising `capabilities.cancel`. */
  cancelableTools: Set<string>
  /** Terminals currently advertising `capabilities.cancel`. */
  cancelableTerminals: Set<string>
  /** Tracked titles for tool calls to label background work rows. */
  toolTitles: Map<string, string>
  /** Replay progress during `session/resume` with `replayFrom`. */
  replay: ReplayState | null
  /** Trailing Antigravity inline warning or error notice observed during the active prompt. */
  agyTurnNotice: { id: string | null; message: string } | null
}

function newRunState(): SessionRunState {
  return {
    state: 'idle',
    pendingPrompt: null,
    activePrompt: null,
    agentTurnActive: false,
    agentTurnStartedAt: null,
    turn: 0,
    lastIdleSignature: null,
    backgroundToolCalls: new Set(),
    toolCallTurns: new Map(),
    echoedUserMessages: new Set(),
    setupCommands: null,
    cancelableTools: new Set(),
    cancelableTerminals: new Set(),
    toolTitles: new Map(),
    replay: null,
    agyTurnNotice: null,
  }
}

function canonicalizeJson(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJson(item))
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    const record = value as Record<string, unknown>
    for (const key of Object.keys(record).sort()) {
      const entry = record[key]
      if (entry === undefined) continue
      out[key] = canonicalizeJson(entry)
    }
    return out
  }
  return value
}

/**
 * Canonical completion signature for an `idle` `state_update` (excluding `background`),
 * used to distinguish idempotent repeated pre-prompt idle snapshots from fresh completions.
 */
function idleCompletionSignature(update: IdleStateUpdate & { state: 'idle' }): string | null {
  if (update.stopReason == null || IdleStateUpdate.isNone(update)) return null
  const normalized: Record<string, unknown> = {}
  const record = update as Record<string, unknown>
  for (const key of Object.keys(record).sort()) {
    if (key === 'sessionUpdate' || key === 'state' || key === 'background') continue
    const value = record[key]
    if (value === undefined) continue
    if ((key === 'usage' || key === '_meta') && value === null) continue
    if (key === 'usage' && typeof value === 'object') {
      const usage: Record<string, unknown> = {}
      const usageRecord = value as Record<string, unknown>
      for (const usageKey of Object.keys(usageRecord).sort()) {
        const usageValue = usageRecord[usageKey]
        if (usageValue === undefined || usageValue === null) continue
        usage[usageKey] = canonicalizeJson(usageValue)
      }
      if (Object.keys(usage).length > 0) normalized.usage = usage
      continue
    }
    normalized[key] = canonicalizeJson(value)
  }
  return JSON.stringify(normalized)
}

function isTerminalToolCallUpdate(update: SessionUpdate): boolean {
  return (
    SessionUpdate.isToolCallUpdate(update) &&
    (update.status === 'completed' || update.status === 'failed' || update.status === 'cancelled')
  )
}

function isForegroundActivityUpdate(
  run: SessionRunState,
  active: ActivePrompt,
  update: SessionUpdate,
): boolean {
  if (
    SessionUpdate.isAgentMessageChunk(update) ||
    SessionUpdate.isAgentMessage(update) ||
    SessionUpdate.isAgentThoughtChunk(update) ||
    SessionUpdate.isAgentThought(update) ||
    SessionUpdate.isPlanUpdate(update) ||
    SessionUpdate.isCompactionUpdate(update) ||
    SessionUpdate.isCompactionSummaryChunk(update)
  ) {
    return true
  }
  if (SessionUpdate.isToolCallUpdate(update) || SessionUpdate.isToolCallContentChunk(update)) {
    return (
      !run.backgroundToolCalls.has(update.toolCallId) &&
      run.toolCallTurns.get(update.toolCallId) === active.turn
    )
  }
  return false
}

function v2Transport(transport: AcpTransport | AgentTransport): { stream: Stream; close(): void } {
  if ('kind' in transport && transport.kind === 'stdio') {
    const stream = ndJsonStream(
      Writable.toWeb(transport.stdin as Writable) as WritableStream<Uint8Array>,
      Readable.toWeb(transport.stdout as Readable) as ReadableStream<Uint8Array>,
    )
    return { stream, close: () => {} }
  }
  return { stream: transport.stream as Stream, close: () => transport.close() }
}

function routerText(error: { message: string; data?: unknown }): string {
  const data = error.data as { reason?: unknown; folder?: unknown } | null
  if (data?.reason === 'folder_missing') {
    return t('agent.sessionFolderMissing', { folder: String(data.folder ?? '(none)') })
  }
  if (data?.reason === 'no_session_flag') return t('agent.noSessionFlag')
  return formatRpcErrorMessage(error)
}

const GLM_MISSING_KEY = /no api key found.*Z_AI_API_KEY/i

function glmMissingKeyText(error: { message: string; data?: unknown }): string | null {
  const details = (error.data as { details?: unknown } | null)?.details
  if (typeof details === 'string' && GLM_MISSING_KEY.test(details)) return details
  if (GLM_MISSING_KEY.test(error.message)) return error.message
  return null
}

function agyRefreshFailureText(error: { message: string; data?: unknown }): string | null {
  const details = (error.data as { details?: unknown } | null)?.details
  if (typeof details === 'string' && isAgyTokenRefreshFailure(details)) return details
  const routed = routerText(error)
  if (isAgyTokenRefreshFailure(routed)) return routed
  if (isAgyTokenRefreshFailure(error.message)) return error.message
  return null
}

function agyTransientNetworkText(error: { message: string; data?: unknown }): string | null {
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

/** 单个 ACP v2 会话取消链路的关键时间点（单调时钟毫秒）。 */
interface AcpV2CancelTrace {
  startedAt: number
  notifiedAt: number | null
  responseAt: number | null
}

function v2ElapsedMs(start: number, end: number): number {
  return Math.max(0, Math.round(end - start))
}

function toV2ElicitationResponse(answer: {
  action: string
  content?: unknown
}):
  | { action: 'accept'; content?: Record<string, string | number | boolean | string[]> }
  | { action: 'decline' }
  | { action: 'cancel' } {
  if (answer.action === 'accept') {
    const content =
      typeof answer.content === 'object' && answer.content !== null
        ? (answer.content as Record<string, string | number | boolean | string[]>)
        : undefined
    return { action: 'accept' as const, ...(content ? { content } : {}) }
  }
  if (answer.action === 'decline') return { action: 'decline' as const }
  return { action: 'cancel' as const }
}

function isV2AgentMessageBoundary(update: SessionUpdate): boolean {
  return (
    SessionUpdate.isUserMessageChunk(update) ||
    SessionUpdate.isUserMessage(update) ||
    SessionUpdate.isAgentMessageChunk(update) ||
    SessionUpdate.isToolCallUpdate(update) ||
    SessionUpdate.isToolCallContentChunk(update) ||
    SessionUpdate.isTerminalUpdate(update) ||
    SessionUpdate.isTerminalOutputChunk(update) ||
    SessionUpdate.isPlanUpdate(update) ||
    SessionUpdate.isPlanRemoved(update) ||
    SessionUpdate.isNotice(update) ||
    SessionUpdate.isCompactionUpdate(update) ||
    SessionUpdate.isCompactionSummaryChunk(update) ||
    SessionUpdate.isSessionMessage(update) ||
    SessionUpdate.isSessionMessageChunk(update) ||
    SessionUpdate.isSubagentUpdate(update)
  )
}

interface V2HiddenCollector {
  onUpdate: (update: SessionUpdate) => void
  hadDenial: boolean
  deniedTools: Set<string>
  cancelled: boolean
}

export class AcpV2Connection implements AgentConnection {
  private readonly connection: ClientConnection
  private readonly targets = new Map<string, SessionTarget>()
  private readonly pending = new Map<string, { at: number; updates: SessionUpdate[] }>()
  private readonly unregistered = new Set<string>()
  private readonly collectors = new Map<string, V2HiddenCollector>()
  /** 隐藏会话（侧聊/摘要等）打开或 fork 时的工作目录，用于只读权限敏感路径判定。 */
  private readonly hiddenCwds = new Map<string, string>()
  private readonly agyUserAskRules = new AgyUserAskRules()
  private readonly runs = new Map<string, SessionRunState>()
  private readonly subagentParents = new Map<string, string>()
  private readonly terminals = new V2TerminalTracker()
  private readonly gooseCalls = new Map<string, { tokens: TokenTotals | null; ids: Set<string> }>()
  private readonly cancelTraces = new Map<string, AcpV2CancelTrace>()
  private readonly acpMetrics: AcpMetrics
  private readonly unprompted = new Set<string>()
  private readonly agyHidden = new Set<string>()
  private readonly agyDirtyHidden = new Set<string>()
  private readonly cursorBooleanSelects = new Map<string, CursorBooleanSelectEncoding>()
  /** The effort options of Devin's models, by model id, as its sessions showed them. */
  private readonly devinEfforts = new Map<string, ConfigOption>()
  private readonly agyCleaner: AgySessionCleaner | null = null
  private readonly agyAppDataDirs = new Map<string, string>()
  private readonly agyListedAppDataDirs = new Map<string, string>()
  private readonly agyModes = new Map<string, ConfigOption>()
  /** 按会话缓存 Antigravity 最新已知配置，用于 `prompt` / `setConfigOption` 模型前置校验。 */
  private readonly agyConfigs = new Map<string, ConfigOption[]>()
  /** Antigravity sessions whose backing `agy acp` subprocess reported an empty/poisoned model table. */
  private readonly agyPoisonedSessions = new Set<string>()
  /** Working directory of each agy session for disk-based skill tagging. */
  private readonly agySkillCwds = new Map<string, string>()
  /** Configured MCP server names per agy session for accurate `mcp_<server>_<tool>` splitting. */
  private readonly agyMcpServers = new Map<string, readonly string[]>()
  /** Servers seen in agy's own configuration, kept once seen since a running agy keeps them. */
  private readonly agyConfigServers = new Set<string>()
  kettuMcpDisabled = false
  /** Skill names discovered on disk per agy working directory, to tag skills as stackable. */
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
  /** Per-session subprocess identity injected by session-router (`sh.kettu/session-process`). */
  private readonly sessionProcesses = new Map<string, ProcessId>()
  /** Watches active agy prompts' acp-server logs for upstream stream timeout/retry events. */
  private agyStreamRetry: AgyStreamRetryWatcher | null = null
  /** Per-session streaming strippers for leaked upstream Antigravity `<SYSTEM_MESSAGE>` blocks. */
  private readonly agySystemStrippers = new Map<
    string,
    { stripper: AgySystemMessageStripper; messageId: string | null }
  >()
  private readonly agyReplayCompaction = new AgyReplayCompactionState()
  private readonly agyRestart = new AgyRestartState()
  private readonly muted = new Set<string>()
  /** CodeBuddy sessions whose reported initial model has not yet been sent back explicitly. */
  private readonly codebuddyUnsyncedModels = new Map<string, CodebuddyInitialModel>()
  /** CodeBuddy sessions whose runtime model has already been explicitly synced in this attachment. */
  private readonly codebuddySyncedModels = new Set<string>()
  /** Deduplicates concurrent pre-prompt or pre-option CodeBuddy initial model sync requests. */
  private readonly codebuddySyncInFlight = new Map<string, Promise<CodebuddyModelSyncResult>>()
  private readonly openAsks = new OpenAsks()
  private readonly droidConfig = new DroidSessionConfig(() => this.hooks)
  private ompElicitationSeq = 0
  private droidElicitationSeq = 0
  private version: string | null = null
  private canCloseSession = false
  private canResumeSession = false
  private fullAccess = false
  private readonly fullAccessSessions = new Map<string, boolean>()
  private readonly modeOptionIds = new Map<string, string>()
  private codebuddyNoPersist = false
  private agyAppDataDirRouting = false
  private initCapabilities: Pick<
    AgentInit['capabilities'],
    'closeSession' | 'deleteSession'
  > | null = null
  private routerCapabilitiesMeta: Record<string, unknown> | null = null
  readonly offersFullAccess?: () => boolean
  /** Mounted only on Antigravity connections: rewinds via native per-turn `session/fork`. */
  readonly canForkRewind?: (sessionId: string, cwd: string) => Promise<boolean>
  readonly rewindSession?: (
    sessionId: string,
    cwd: string,
    point: RewindPoint,
    title: string | null,
  ) => Promise<RewoundSession>
  private removal: Removal | null = null
  private signIn: SignInClient | null = null
  private readonly signInRequests = new Map<string, SignInClient>()
  private hasAuthMethods = false
  private supportsAdditionalDirectories = false
  /** Whether a crow-cli session-open RPC has already been attempted on this connection. */
  private hasAttemptedCrowSession = false
  private supportsSystemPrompt = false
  private mcpSupport = { stdio: false, http: false }

  /** 判断当前 ACP v2 连接是否属于 Antigravity（含多账号实例）。 */
  private get agy(): boolean {
    return this.hooks.agentId !== undefined && harnessOf(this.hooks.agentId) === 'antigravity'
  }

  /** 判断当前 ACP v2 连接是否属于 OMP（含多账号实例）。 */
  private get omp(): boolean {
    return this.hooks.agentId !== undefined && harnessOf(this.hooks.agentId) === 'omp'
  }

  /** Whether this connection belongs to Factory Droid, including its added agents. */
  private get droid(): boolean {
    return this.hooks.agentId !== undefined && harnessOf(this.hooks.agentId) === 'droid'
  }

  private get codebuddy(): boolean {
    return this.hooks.agentId !== undefined && harnessOf(this.hooks.agentId) === 'codebuddy'
  }

  private constructor(
    private readonly transport: { stream: Stream; close(): void },
    private readonly hooks: AcpHooks,
    private readonly skipTraffic = false,
  ) {
    if (this.agy) {
      this.offersFullAccess = () => this.fullAccess
      this.canForkRewind = (sessionId) => this.canAgyForkRewind(sessionId)
      this.rewindSession = (sessionId, cwd, point) => this.rewindAgySession(sessionId, cwd, point)
      const platform = hooks.platform ?? (process.platform as Platform)
      const directCli = agyDirectCli(hooks.spec)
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
      this.agyStreamRetry = new AgyStreamRetryWatcher({
        home: () => this.agyHomeDir(),
        platform,
        processOf: (sessionId) => this.sessionProcessRoot(sessionId),
        appDataDirOf: (sessionId) => this.agyAppDataDirs.get(this.rootOf(sessionId)),
        hasConcurrentSession: (sessionId, pid) => this.hasConcurrentAgySession(sessionId, pid),
        emit: (sessionId, effect) => this.deliverModelRetry(sessionId, effect),
        pollMs: hooks.agyStreamRetryPollMs,
      })
    }
    const app = client({ name: 'Kettu' })
      .onNotification(methods.client.session.update, (ctx) => {
        this.deliver(ctx.params.sessionId, ctx.params.update)
      })
      .onRequest(methods.client.session.requestPermission, async (ctx) => {
        const target = this.targets.get(ctx.params.sessionId)
        if (!target) {
          // 隐藏收集会话（侧聊 fork/hidden、后台标题/摘要等）不在 targets 中，按只读策略静默裁决：
          // 安全只读工具放行，写/执行/危险/未知工具返回 reject_once 而非 cancelled，避免整轮中止。
          const collector = this.collectors.get(ctx.params.sessionId)
          if (collector) {
            const subject = ctx.params.subject
            const toolCall =
              subject && RequestPermissionSubject.isToolCall(subject) ? subject.toolCall : null
            const userAskRules = this.agy
              ? await this.agyUserAskRules.read(this.hooks.home)
              : undefined
            const resolved = resolveHiddenPermission(toolCall, ctx.params.options, {
              cwd: this.hiddenCwds.get(ctx.params.sessionId) ?? null,
              agy: this.agy,
              platform: this.hooks.platform,
              homeDir: this.hooks.home,
              userAskRules,
            })
            if (resolved.decision !== 'allow_once') {
              collector.hadDenial = true
              const subjectFallback =
                subject &&
                !RequestPermissionSubject.isToolCall(subject) &&
                typeof subject.type === 'string'
                  ? subject.type
                  : null
              const deniedName = describeHiddenDeniedTool(toolCall, subjectFallback)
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
          hooks.log('warn', `Permission request for unknown session ${ctx.params.sessionId}`)
          return { outcome: { outcome: 'cancelled' as const } }
        }
        const run = this.runOf(ctx.params.sessionId)
        const baseContext = target.context()
        const context =
          baseContext.platform !== undefined || this.hooks.platform === undefined
            ? baseContext
            : { ...baseContext, platform: this.hooks.platform }
        let permissionParams = ctx.params
        let unwrappedTool: V1ToolCallUpdate | null = null
        if (this.agy) await this.readAgyConfigServers()
        if (ctx.params.subject && RequestPermissionSubject.isToolCall(ctx.params.subject)) {
          const rawTool = ctx.params.subject.toolCall as unknown as V1ToolCallUpdate
          if (this.agy) {
            unwrappedTool = unwrapAgyMcpTool(rawTool, context.scope)
            const shapedTool = fromAgy(unwrappedTool, this.agyMcpServersFor(ctx.params.sessionId))
            permissionParams = {
              ...ctx.params,
              subject: {
                ...ctx.params.subject,
                toolCall: shapedTool as unknown as typeof ctx.params.subject.toolCall,
              },
            }
          } else {
            unwrappedTool = rawTool
          }
        }
        let mcpTool: PermissionRequest['mcpTool']
        if (unwrappedTool) {
          mcpTool = this.agy
            ? permissionMcpTool(
                unwrappedTool,
                resolveAgyMcpIdentity(unwrappedTool, this.agyMcpServersFor(ctx.params.sessionId)),
              )
            : titledMcpTool(unwrappedTool, unwrappedTool.title)
        }
        if (this.isSessionFullAccess(ctx.params.sessionId, target)) {
          const mappedOptions = mapV2PermissionOptions(permissionParams.options)
          const allowOption =
            mappedOptions.find((option) => option.kind === 'allow_once') ??
            mappedOptions.find((option) => option.kind === 'allow_always')
          if (allowOption) {
            // Respect PLUG-7: permission plugins may still deny before auto-allowing.
            if (target.hasPermissionPlugins?.() && target.checkPermissionPlugin) {
              const mapped = mapV2PermissionRequest(permissionParams, previewContext(context), {
                sessionId: ctx.params.sessionId,
                terminals: this.terminals,
                echoedUserMessages: run.echoedUserMessages,
              })
              const denied = await target.checkPermissionPlugin(
                {
                  toolCallId: mapped.toolCallId,
                  toolEntryId: mapped.entryId,
                  output: mapped.output,
                  options: mapped.options,
                  ...(mapped.reason ? { reason: mapped.reason } : {}),
                },
                ctx.signal,
              )
              if (denied !== null) {
                const picked = optionAnswer(denied)
                return picked === 'cancelled'
                  ? { outcome: { outcome: 'cancelled' as const } }
                  : { outcome: { outcome: 'selected' as const, optionId: picked.optionId } }
              }
            }
            return { outcome: { outcome: 'selected' as const, optionId: allowOption.id } }
          }
        }
        const mapped = mapV2PermissionRequest(permissionParams, context, {
          sessionId: ctx.params.sessionId,
          terminals: this.terminals,
          echoedUserMessages: run.echoedUserMessages,
        })
        let answer: PermissionAnswer
        try {
          answer = await target.requestPermission(
            {
              toolCallId: mapped.toolCallId,
              toolEntryId: mapped.entryId,
              output: mapped.output,
              options: mapped.options,
              ...(mcpTool !== undefined ? { mcpTool } : {}),
              ...(mapped.reason ? { reason: mapped.reason } : {}),
            },
            ctx.signal,
          )
        } catch {
          return { outcome: { outcome: 'cancelled' as const } }
        }
        const picked = optionAnswer(answer)
        if (picked === 'cancelled') return { outcome: { outcome: 'cancelled' as const } }
        return { outcome: { outcome: 'selected' as const, optionId: picked.optionId } }
      })
      .onRequest(methods.client.elicitation.create, async (ctx) => {
        const sessionId = (ctx.params as { sessionId?: unknown }).sessionId
        const asked = typeof sessionId === 'string' ? this.targets.get(sessionId) : undefined
        if (this.agy && asksQuestions(this.version) && asked && typeof sessionId === 'string') {
          let answer
          try {
            answer = await this.openAsks.run(ctx.params, ctx.signal, (signal) =>
              askInCard(ctx.params, asked, signal, this.version, (message) =>
                hooks.log('info', message, { sessionId }),
              ),
            )
          } catch (error) {
            if (error instanceof UnsupportedQuestionError) {
              throw RequestError.invalidParams(undefined, error.message)
            }
            throw error
          }
          if (answer) return toV2ElicitationResponse(answer)
          if (ctx.params.mode === 'form') {
            const info = describeAgyForm(ctx.params)
            const detail = `unrecognized agy form elicitation (toolCallId=${info.toolCallId ?? 'none'}, keys=${info.keys.join(',') || 'none'})`
            hooks.ignored(sessionId, detail)
            hooks.log('warn', detail, {
              sessionId,
              toolCallId: info.toolCallId,
              keys: info.keys,
            })
            if (info.toolCallId !== null) {
              throw RequestError.invalidParams(undefined, detail)
            }
            return { action: 'decline' as const }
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
          hooks.log('info', `agy hidden session ${sessionId} form elicitation declined`)
          return { action: 'decline' as const }
        }
        if (this.omp && asked && typeof sessionId === 'string') {
          let ompResponse
          try {
            ompResponse = await this.handleOmpElicitation(sessionId, ctx.params, asked, ctx.signal)
          } catch (error) {
            if (error instanceof UnsupportedQuestionError) {
              throw RequestError.invalidParams(undefined, error.message)
            }
            throw error
          }
          if (ompResponse) return toV2ElicitationResponse(ompResponse)
          if (ctx.params.mode === 'form') {
            const info = describeOmpForm(ctx.params)
            const detail = `unrecognized omp form elicitation (keys=${info.keys.join(',') || 'none'})`
            hooks.ignored(sessionId, detail)
            hooks.log('warn', detail, { sessionId, keys: info.keys })
            throw RequestError.invalidParams(undefined, detail)
          }
        }
        if (this.droid && asked && typeof sessionId === 'string') {
          const answer = await handleDroidElicitation({
            params: ctx.params,
            signal: ctx.signal,
            sessionId,
            target: asked,
            openAsks: this.openAsks,
            fallbackToolCallId: `droid-elicit-${++this.droidElicitationSeq}`,
            agentName: this.hooks.name,
            hooks,
            onUnsupported: (msg) => RequestError.invalidParams(undefined, msg),
          })
          if (answer) return toV2ElicitationResponse(answer)
        }
        const page = requestUrlElicitation(ctx.params)
        const signIn = page ? this.signInRequests.get(page.requestId) : undefined
        if (!page || !signIn) {
          hooks.ignored(
            typeof sessionId === 'string' ? sessionId : null,
            `elicitation/create (${String(ctx.params.mode)}) outside a sign-in`,
          )
          return { action: 'decline' as const }
        }
        if (signIn.signal.aborted) return { action: 'cancel' as const }
        signIn.openLink(page.url)
        return { action: 'accept' as const }
      })
      .onNotification(methods.client.elicitation.complete, () => {})
      .onNotification(methods.client.auth.statusUpdate, (ctx) => {
        const status = mapReportedAuthStatus(ctx.params)
        if (!status) hooks.ignored(null, 'auth/status_update with an unknown shape')
        else {
          hooks.authState?.(status.state)
          if (status.account) hooks.account(status.account)
        }
      })
      .onNotification(
        '_auth/status_update',
        (params: unknown) => params,
        (ctx) => {
          const account = mapAuthStatus(ctx.params)
          if (account) hooks.account(account)
          else hooks.ignored(null, '_auth/status_update with an unknown shape')
        },
      )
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
        if (!ctx.method.startsWith('$/')) hooks.ignored(null, `notification ${ctx.method}`)
      })

    this.connection = app.connect(this.tap(transport.stream))
    this.acpMetrics = new AcpMetrics({
      target: (id) => this.targets.get(id),
      ...(hooks.requestLog ? { log: hooks.requestLog } : {}),
    })
    void this.connection.closed.then(() => {
      this.droidConfig.clear()
      this.agyStreamRetry?.stop()
      this.rejectAllActivePrompts()
      this.agySystemStrippers.clear()
      this.agyReplayCompaction.clear()
    })
  }

  static connect(
    transport: AcpTransport | AgentTransport,
    hooks: AcpHooks,
    options?: { skipTraffic?: boolean },
  ): AcpV2Connection {
    return new AcpV2Connection(v2Transport(transport), hooks, options?.skipTraffic ?? false)
  }

  private get goose(): boolean {
    return this.hooks.agentId !== undefined && harnessOf(this.hooks.agentId) === 'goose'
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

  private get crow(): boolean {
    return this.hooks.agentId !== undefined && harnessOf(this.hooks.agentId) === 'crow-cli'
  }

  private async handleOmpElicitation(
    sessionId: string,
    params: unknown,
    target: SessionTarget,
    signal: AbortSignal,
  ) {
    const planPrompt = parseOmpPlanApproval(params)
    if (planPrompt) {
      const outcome = await promptOmpPlanApproval(planPrompt, {
        toolCallId: `omp-plan-${++this.ompElicitationSeq}`,
        planMarkdown: null,
        preferredMode: OMP_AUTO_MODE,
        target,
        signal,
      })
      if (outcome.approvedMode === null && outcome.note) {
        const note = outcome.note
        queueMicrotask(() => {
          void this.steer(sessionId, [{ type: 'text', text: note }]).catch(() => {})
        })
      }
      return outcome.response
    }
    return await askOmpInCard(params, {
      toolCallId: `omp-elicit-${++this.ompElicitationSeq}`,
      target,
      signal,
      agentName: this.hooks.name,
    })
  }

  private mapConfig(
    options: Parameters<typeof mapV2Config>[0],
    sid?: string,
    opts?: SessionOptions,
  ): ConfigOption[] {
    const mapped = mapV2Config(options)
    if (this.cursor) return normalizeCursorConfig(mapped, this.cursorBooleanSelects)
    if (this.agy) return sanitizeAgyModelChoices(mapped)
    if (this.devin) return nameDevinModels(mapped, this.devinEfforts)
    if (this.droid) {
      if (sid && opts) this.droidConfig.noteSessionOptions(sid, opts)
      return this.droidConfig.filter(mapped, sid)
    }
    return mapped
  }

  private mapUpdate(
    sessionId: string,
    update: SessionUpdate,
    target: SessionTarget,
    run: SessionRunState,
  ) {
    if (SessionUpdate.isConfigOptionUpdate(update)) {
      const mapped = this.mapConfig(update.configOptions, sessionId)
      if (!this.isReplayInProgress(sessionId, run)) {
        this.syncFullAccessState(sessionId, mapped, 'preserve')
      }
      if (this.codebuddy && !this.codebuddySyncedModels.has(sessionId)) {
        const selection = codebuddyModelSelection(mapped)
        if (selection) this.codebuddyUnsyncedModels.set(sessionId, selection)
      }
      const merged = mergeConfig(target.context().thread.session.config, mapped)
      const next = this.agy ? clampConfigThoughtLevel(merged).config : merged
      if (this.agy) this.agyConfigs.set(sessionId, next)
      return {
        patches: [
          {
            op: 'session.update' as const,
            changes: {
              config: next,
            },
          },
        ],
        effects: [],
      }
    }
    const baseContext = target.context()
    const context =
      baseContext.platform !== undefined || this.hooks.platform === undefined
        ? baseContext
        : { ...baseContext, platform: this.hooks.platform }
    let effectiveUpdate: SessionUpdate = update
    let mediaBudgetNotice: string | null = null
    const replaying = context.replaying
    if (this.agy) {
      if (SessionUpdate.isAgentMessageChunk(update) && ContentBlock.isText(update.content)) {
        const inlineWarning = parseAgyInlineWarning(update.content.text)
        if (inlineWarning !== null) {
          if (!replaying && run.activePrompt !== null && isAgyPoisonedModelError(inlineWarning)) {
            run.agyTurnNotice = { id: null, message: inlineWarning }
            return { patches: [], effects: [] }
          }
          const noticeText = isAgyInlineMediaBudgetError(inlineWarning)
            ? formatAgyInlineMediaBudgetError({
                agent: this.hooks.name,
                version: this.version,
                rawMessage: inlineWarning,
              })
            : inlineWarning
          const id = context.nextId()
          const out: MapperOutput = { patches: [], effects: [] }
          addEntry(context, out, {
            kind: 'notice',
            id,
            severity: 'error',
            title: noticeText,
          })
          if (!replaying && run.activePrompt !== null) {
            run.agyTurnNotice = { id, message: noticeText }
          }
          return out
        }
        if (!replaying && update.content.text !== '') {
          run.agyTurnNotice = null
        }
      } else if (SessionUpdate.isNotice(update) && update.severity === 'error') {
        const rawMessage = update.description
          ? `${update.title}: ${update.description}`
          : update.title
        if (!replaying && run.activePrompt !== null && isAgyPoisonedModelError(rawMessage)) {
          run.agyTurnNotice = { id: null, message: rawMessage }
          return { patches: [], effects: [] }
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
      } else if (
        !replaying &&
        (SessionUpdate.isAgentThoughtChunk(update) ||
          SessionUpdate.isAgentThought(update) ||
          SessionUpdate.isToolCallUpdate(update) ||
          SessionUpdate.isToolCallContentChunk(update) ||
          SessionUpdate.isPlanUpdate(update) ||
          SessionUpdate.isAgentMessage(update))
      ) {
        run.agyTurnNotice = null
      }
    }
    if (this.agy && SessionUpdate.isToolCallUpdate(effectiveUpdate)) {
      const shaped = fromAgy(
        unwrapAgyMcpTool(effectiveUpdate as unknown as V1ToolCallUpdate, context.scope),
        this.agyMcpServersFor(sessionId),
        // A null content clears the call's, so only an omitted one keeps it.
        effectiveUpdate.content === undefined &&
          hasToolContent(context, effectiveUpdate.toolCallId),
      ) as unknown as typeof effectiveUpdate
      if (typeof shaped.title === 'string' && shaped.title !== '') {
        run.toolTitles.set(shaped.toolCallId, shaped.title)
      }
      effectiveUpdate = shaped
    }
    const cwd = this.agy ? this.agySkillCwdOf(sessionId) : undefined
    const skills = cwd ? this.agySkillsForCwd(cwd) : undefined
    if (this.agy && SessionUpdate.isAvailableCommandsUpdate(effectiveUpdate)) {
      this.agyRawCommands.set(sessionId, {
        commands: effectiveUpdate.availableCommands,
        skills,
      })
      if (cwd) this.refreshAgySkillsIfStale(cwd)
    }
    const mapped = mapV2SessionUpdate(effectiveUpdate, context, {
      sessionId,
      terminals: this.terminals,
      echoedUserMessages: run.echoedUserMessages,
      ...(skills ? { skills } : {}),
      ...(this.hooks.stackableCommands ? { stackable: this.hooks.stackableCommands } : {}),
    })
    if (
      this.agy &&
      !replaying &&
      run.activePrompt !== null &&
      SessionUpdate.isNotice(update) &&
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
        run.agyTurnNotice = { id: added?.entry.id ?? null, message }
      }
    }
    return mapped
  }

  private tap(stream: Stream): Stream {
    const hooks = this.hooks
    const skipTraffic = this.skipTraffic
    const readable = stream.readable.pipeThrough(
      new TransformStream<AnyMessage, AnyMessage>({
        transform: (message, controller) => {
          if (!skipTraffic) hooks.traffic('in', message)
          controller.enqueue(message)
        },
      }),
    )
    const writer = stream.writable.getWriter()
    const writable = new WritableStream<AnyMessage>({
      write: (message) => {
        if (!skipTraffic) hooks.traffic('out', message)
        if (this.signIn && 'method' in message && message.method === methods.agent.auth.login) {
          if ('id' in message && message.id !== undefined && message.id !== null) {
            this.signInRequests.set(String(message.id), this.signIn)
          }
        }
        return writer.write(message)
      },
      close: () => writer.close(),
      abort: (reason) => writer.abort(reason),
    })
    return { readable, writable }
  }

  private runOf(sessionId: string): SessionRunState {
    let run = this.runs.get(sessionId)
    if (!run) {
      run = newRunState()
      this.runs.set(sessionId, run)
    }
    return run
  }

  private agySystemStripperOf(sessionId: string): {
    stripper: AgySystemMessageStripper
    messageId: string | null
  } {
    let state = this.agySystemStrippers.get(sessionId)
    if (!state) {
      state = { stripper: new AgySystemMessageStripper(), messageId: null }
      this.agySystemStrippers.set(sessionId, state)
    }
    return state
  }

  private emitStrippedAgyText(
    sessionId: string,
    target: SessionTarget,
    text: string,
    messageId: string | null,
  ): void {
    if (text === '') return
    const run = this.runOf(sessionId)
    const baseContext = target.context()
    if (!baseContext.replaying) {
      this.agySystemStrippers.get(sessionId)?.stripper.noteVisibleText(text)
    }
    const context =
      baseContext.platform !== undefined || this.hooks.platform === undefined
        ? baseContext
        : { ...baseContext, platform: this.hooks.platform }
    const chunk: SessionUpdate = {
      sessionUpdate: 'agent_message_chunk',
      messageId: messageId ?? '',
      content: { type: 'text', text },
    }
    const out = mapV2SessionUpdate(chunk, context, {
      sessionId,
      terminals: this.terminals,
      echoedUserMessages: run.echoedUserMessages,
    })
    if (out.patches.length > 0 || out.effects.length > 0) target.apply(out)
  }

  private flushAgySystemBoundary(sessionId: string, target: SessionTarget | undefined): void {
    if (!this.agy) return
    const state = this.agySystemStrippers.get(sessionId)
    if (!state) return
    const messageId = state.messageId
    const text = state.stripper.flushBoundary()
    state.stripper.commitMessageStats()
    state.messageId = null
    if (text !== '' && target) this.emitStrippedAgyText(sessionId, target, text, messageId)
  }

  private finishAgySystem(
    sessionId: string,
    target: SessionTarget | undefined,
    mode: 'end' | 'abort' | 'replay',
  ): void {
    if (!this.agy) return
    if (mode === 'replay' || mode === 'abort') {
      this.agyReplayCompaction.finish(
        sessionId,
        mode === 'replay' && target
          ? () => target.apply(createAgyCompactionOutput(target.context()))
          : undefined,
      )
    }
    const state = this.agySystemStrippers.get(sessionId)
    if (!state) return
    const messageId = state.messageId
    const text = state.stripper.finish(mode)
    state.messageId = null
    if (text !== '' && target) this.emitStrippedAgyText(sessionId, target, text, messageId)
    reportAgyStrippedTurn(state.stripper, mode, sessionId, target, this.hooks.log, {
      afterAgent: false,
    })
  }

  private deliverToTarget(
    sessionId: string,
    update: SessionUpdate,
    target: SessionTarget,
    run: SessionRunState,
  ): void {
    let effectiveUpdate: SessionUpdate = update
    let emitCompactionAfter = false
    if (this.agy) {
      if (this.agyRestart.shouldSuppressV2(sessionId, update)) return
      const replayAction = target.context().replaying
        ? this.agyReplayCompaction.onV2Update(sessionId, update, target, () =>
            this.flushAgySystemBoundary(sessionId, target),
          )
        : 'passthrough'
      if (replayAction === 'handled') return
      emitCompactionAfter = replayAction === 'emit_after'
      if (!this.isReplayInProgress(sessionId, run) && matchesAgyV2ServerRestartUpdate(update)) {
        this.agyRestart.markNeedsReattach(this.rootOf(sessionId))
      }
      if (SessionUpdate.isAgentMessageChunk(update) && ContentBlock.isText(update.content)) {
        if (parseAgyInlineWarning(update.content.text) !== null) {
          this.flushAgySystemBoundary(sessionId, target)
        } else {
          const state = this.agySystemStripperOf(sessionId)
          if (state.messageId !== null && state.messageId !== update.messageId) {
            this.flushAgySystemBoundary(sessionId, target)
          }
          state.messageId = update.messageId
          const clean = state.stripper.push(update.content.text)
          if (!target.context().replaying && update.content.text !== '') {
            run.agyTurnNotice = null
          }
          if (clean === '') return
          if (!target.context().replaying) state.stripper.noteVisibleText(clean)
          effectiveUpdate = {
            ...update,
            content: { ...update.content, text: clean },
          }
        }
      } else if (SessionUpdate.isAgentMessageChunk(update)) {
        this.flushAgySystemBoundary(sessionId, target)
        if (!target.context().replaying) {
          this.agySystemStripperOf(sessionId).stripper.noteVisibleOutput()
        }
      } else if (SessionUpdate.isAgentMessage(update)) {
        const existingState = this.agySystemStrippers.get(sessionId)
        if (existingState) {
          if (existingState.messageId !== null && existingState.messageId !== update.messageId) {
            this.flushAgySystemBoundary(sessionId, target)
          } else if (update.content !== undefined) {
            existingState.stripper.reset()
            existingState.stripper.discardMessageStats()
            existingState.messageId = null
          } else {
            this.flushAgySystemBoundary(sessionId, target)
          }
        }
        if (update.content !== undefined && update.content !== null) {
          const state = this.agySystemStripperOf(sessionId)
          state.stripper.reset()
          state.messageId = update.messageId
          let hasNonText = false
          let hasText = false
          let emittedAnyText = false
          const blocks: ContentBlock[] = []
          for (const block of update.content) {
            if (ContentBlock.isText(block)) {
              hasText = true
              const clean = state.stripper.push(block.text)
              if (clean !== '') {
                emittedAnyText = true
                if (!target.context().replaying) state.stripper.noteVisibleText(clean)
                blocks.push({ ...block, text: clean })
              }
            } else {
              hasNonText = true
              if (!target.context().replaying) state.stripper.noteVisibleOutput()
              // Held text belongs before this block, not at the end of the message.
              const held = state.stripper.flushBoundary()
              if (held !== '') {
                if (!target.context().replaying) state.stripper.noteVisibleText(held)
                blocks.push({ type: 'text', text: held })
              }
              blocks.push(block)
            }
          }
          if (hasText && !hasNonText && !emittedAnyText) {
            const existingId = findMessageEntryId(target.context(), 'agent', update.messageId)
            if (!existingId) {
              if (!target.context().replaying) run.agyTurnNotice = null
              return
            }
          }
          effectiveUpdate = { ...update, content: blocks }
        }
      } else if (isV2AgentMessageBoundary(update)) {
        this.flushAgySystemBoundary(sessionId, target)
      }
    }
    const out = this.mapUpdate(sessionId, effectiveUpdate, target, run)
    if (
      this.agy &&
      target.context().replaying &&
      SessionUpdate.isUsageUpdate(effectiveUpdate) &&
      this.agyReplayCompaction.isPendingUsage(sessionId)
    ) {
      out.patches = pendingCompactionUsagePatches(out.patches)
    }
    if (out.patches.length > 0 || out.effects.length > 0) target.apply(out)
    if (emitCompactionAfter) {
      this.agyReplayCompaction.markEmittedAfter(sessionId, () =>
        target.apply(createAgyCompactionOutput(target.context())),
      )
    }
  }

  private rejectAllActivePrompts(): void {
    const closedError = new AgentRequestError('closed', 'The agent connection closed')
    for (const [sessionId, run] of this.runs) {
      this.finishAgySystem(sessionId, this.targets.get(sessionId), 'abort')
      const pending = run.pendingPrompt
      if (pending) {
        run.pendingPrompt = null
        pending.reject(closedError)
      }
      const active = run.activePrompt
      run.agyTurnNotice = null
      if (active) {
        run.activePrompt = null
        clearTimeout(active.settleTimer)
        active.reject(closedError)
      }
      if (run.agentTurnActive) {
        run.agentTurnActive = false
        run.agentTurnStartedAt = null
        this.targets.get(sessionId)?.apply({
          patches: [],
          effects: [{ kind: 'agentTurn', phase: 'failed', error: closedError }],
        })
      }
    }
  }

  private countGooseCall(params: unknown): void {
    const sessionId = (params as { sessionId?: unknown } | null | undefined)?.sessionId
    if (typeof sessionId !== 'string') return
    const run = this.runs.get(sessionId)
    if (!run?.activePrompt && !run?.agentTurnActive) return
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
      this.acpMetrics.onStepTokens(sessionId, tokens)
    }
    this.gooseCalls.set(sessionId, turn)
  }

  private deliver(sessionId: string, update: SessionUpdate): void {
    const run = this.runOf(sessionId)
    const replaying = this.isReplayInProgress(sessionId, run)

    if (
      (SessionUpdate.isToolCallUpdate(update) || SessionUpdate.isToolCallContentChunk(update)) &&
      !run.toolCallTurns.has(update.toolCallId)
    ) {
      run.toolCallTurns.set(update.toolCallId, run.turn)
    }

    // Track entity metadata needed for cancellation, background task labels and subagents.
    if (SessionUpdate.isToolCallUpdate(update)) {
      if (typeof update.title === 'string' && update.title !== '') {
        run.toolTitles.set(update.toolCallId, update.title)
      }
      if (update.capabilities !== undefined) {
        if (update.capabilities?.cancel != null) run.cancelableTools.add(update.toolCallId)
        else run.cancelableTools.delete(update.toolCallId)
      }
      if (
        update.status === 'completed' ||
        update.status === 'failed' ||
        update.status === 'cancelled'
      ) {
        run.cancelableTools.delete(update.toolCallId)
        this.openAsks.ended(sessionId, {
          sessionUpdate: 'tool_call_update',
          toolCallId: update.toolCallId,
          status: update.status === 'cancelled' ? 'failed' : update.status,
        })
      }
    } else if (SessionUpdate.isTerminalUpdate(update)) {
      if (update.capabilities !== undefined) {
        if (update.capabilities?.cancel != null) run.cancelableTerminals.add(update.terminalId)
        else run.cancelableTerminals.delete(update.terminalId)
      }
      if (update.exitStatus != null) {
        run.cancelableTerminals.delete(update.terminalId)
      }
    } else if (SessionUpdate.isSubagentUpdate(update)) {
      this.subagentParents.set(update.sessionId, sessionId)
    } else if (SessionUpdate.isReplayComplete(update)) {
      if (run.replay) run.replay.sawComplete = true
      this.finishAgySystem(sessionId, this.targets.get(sessionId), 'replay')
      return
    } else if (SessionUpdate.isStateUpdate(update)) {
      if (!replaying) {
        this.handleStateUpdate(sessionId, run, update)
      }
      return
    }

    if (
      run.activePrompt &&
      !replaying &&
      !this.subagentParents.has(sessionId) &&
      isForegroundActivityUpdate(run, run.activePrompt, update)
    ) {
      this.noteForegroundActivity(sessionId, run, run.activePrompt, update)
    }

    const collector = this.collectors.get(sessionId)
    if (collector) {
      collector.onUpdate(update)
      return
    }
    if (this.muted.has(sessionId)) return

    const target = this.targets.get(sessionId)
    if (target) {
      const replaying = target.context().replaying
      this.deliverToTarget(sessionId, update, target, run)
      if (!replaying) {
        if (
          SessionUpdate.isAgentMessageChunk(update) ||
          SessionUpdate.isAgentThoughtChunk(update)
        ) {
          this.acpMetrics.onOutput(sessionId, SessionUpdate.isAgentThoughtChunk(update))
          this.agyStreamRetry?.onActivity(sessionId)
        } else if (SessionUpdate.isToolCallUpdate(update)) {
          const done =
            update.status === 'completed' ||
            update.status === 'failed' ||
            update.status === 'cancelled'
          this.acpMetrics.onToolState(sessionId, update.toolCallId, done)
          this.agyStreamRetry?.onActivity(sessionId)
        } else if (
          SessionUpdate.isCompactionUpdate(update) ||
          SessionUpdate.isCompactionSummaryChunk(update)
        ) {
          this.agyStreamRetry?.onActivity(sessionId)
        } else if (
          this.codebuddy &&
          SessionUpdate.isUsageUpdate(update) &&
          (run.activePrompt || run.agentTurnActive)
        ) {
          const call = codebuddyCallSpeed(update, this.acpMetrics.showedThought(sessionId))
          if (call) this.acpMetrics.onTimedCall(sessionId, call)
        }
      }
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
  }

  /** Whether `sessionId` is still receiving historical replay updates prior to `replay_complete`. */
  private isReplayInProgress(sessionId: string, run: SessionRunState): boolean {
    if (run.replay !== null) {
      return run.replay.expected && !run.replay.sawComplete
    }
    if (this.targets.get(sessionId)?.context().replaying === true) return true
    const parentId = this.subagentParents.get(sessionId)
    if (parentId !== undefined) {
      const parentReplay = this.runs.get(parentId)?.replay
      if (parentReplay?.expected && !parentReplay.sawComplete) return true
    }
    return false
  }

  private handleStateUpdate(sessionId: string, run: SessionRunState, update: StateUpdate): void {
    const nextState =
      update.state === 'running' ||
      update.state === 'idle' ||
      update.state === 'requires_action' ||
      update.state === 'unknown'
        ? update.state
        : 'unknown'
    run.state = nextState

    // Sync tracked background tool calls and emit background work snapshot whenever reported.
    const background = (update as { background?: readonly unknown[] | null }).background
    if (Array.isArray(background)) {
      run.backgroundToolCalls.clear()
      for (const raw of background) {
        if (typeof raw !== 'object' || raw === null) continue
        const item = raw as { type?: unknown; toolCallId?: unknown }
        if (item.type === 'tool_call' && typeof item.toolCallId === 'string') {
          run.backgroundToolCalls.add(item.toolCallId)
        }
      }
      this.emitBackground(sessionId, run, background)
    }

    // Subagent child sessions have their own foreground state; never drive a parent's prompt.
    if (this.subagentParents.has(sessionId)) {
      if (StateUpdate.isIdle(update)) {
        this.finishAgySystem(sessionId, this.targets.get(sessionId), 'replay')
      }
      return
    }

    if (nextState === 'running' || nextState === 'requires_action') {
      run.lastIdleSignature = null
      if (run.activePrompt) {
        run.activePrompt.sawActive = true
        run.activePrompt.deferredIdle = null
        clearTimeout(run.activePrompt.settleTimer)
      } else if (!run.agentTurnActive && !this.collectors.has(sessionId)) {
        run.agentTurnActive = true
        run.agentTurnStartedAt = Date.now()
        if (this.agy) {
          const state = this.agySystemStrippers.get(sessionId)
          if (state) {
            state.stripper.beginTurn()
            state.messageId = null
          }
        }
        this.targets.get(sessionId)?.apply({
          patches: [],
          effects: [{ kind: 'agentTurn', phase: 'started' }],
        })
      }
      return
    }

    if (!StateUpdate.isIdle(update)) return

    const signature = idleCompletionSignature(update)
    if (signature !== null) run.lastIdleSignature = signature

    const active = run.activePrompt
    if (active) {
      this.noteIdle(sessionId, run, active, update, signature)
      return
    }

    // Repeated idle snapshots are idempotent and do not signal another completion.
    if (!run.agentTurnActive) return

    const outcome = this.idleOutcome(sessionId, update)
    const startedAt = run.agentTurnStartedAt ?? Date.now()
    run.agentTurnActive = false
    run.agentTurnStartedAt = null
    const target = this.targets.get(sessionId)
    if (target) {
      if (this.agy && outcome.kind === 'error' && outcome.error.kind === 'auth_required') {
        void this.verifyAgyAuthError(outcome.error, startedAt).then((resolved) => {
          this.targets.get(sessionId)?.apply({
            patches: [],
            effects: [{ kind: 'agentTurn', phase: 'failed', error: resolved }],
          })
        })
      } else {
        target.apply({
          patches: [],
          effects: [
            outcome.kind === 'ok'
              ? { kind: 'agentTurn', phase: 'ended', result: outcome.result }
              : { kind: 'agentTurn', phase: 'failed', error: outcome.error },
          ],
        })
      }
    }
  }

  private idleOutcome(
    sessionId: string,
    update: IdleStateUpdate & { state: 'idle' },
    receivedAt = performance.now(),
  ): IdleOutcome {
    const activeCancel = this.cancelTraces.get(sessionId)
    if (activeCancel && activeCancel.responseAt === null) {
      activeCancel.responseAt = receivedAt
    }
    const called = this.gooseCalls.get(sessionId)?.tokens ?? null
    this.gooseCalls.delete(sessionId)
    const run = this.runs.get(sessionId)
    const trailingNotice = this.agy ? (run?.agyTurnNotice ?? null) : null
    if (run) run.agyTurnNotice = null

    if (IdleStateUpdate.isError(update)) {
      this.finishAgySystem(sessionId, this.targets.get(sessionId), 'abort')
      const err = update.error
      const message = err?.message ?? t('notice.turnFailed')
      const code = typeof err?.code === 'number' ? err.code : null
      return {
        kind: 'error',
        error: this.classifyRpcError(code, message, err?.data),
      }
    }

    const tokens = mapV2TokenTotals(update.usage)
    const models: ModelTokens[] = mapModelUsage(update._meta)
    const stopReason = isStopReason(update.stopReason) ? update.stopReason : 'end_turn'
    if (stopReason === 'end_turn' && trailingNotice) {
      this.finishAgySystem(sessionId, this.targets.get(sessionId), 'abort')
      return {
        kind: 'error',
        error: new AgentRequestError(
          'agent_error',
          trailingNotice.message,
          null,
          undefined,
          trailingNotice.id ?? undefined,
        ),
      }
    }
    this.finishAgySystem(
      sessionId,
      this.targets.get(sessionId),
      stopReason === 'end_turn' ? 'end' : 'abort',
    )
    const finalTokens = (this.goose ? called : null) ?? tokens
    this.acpMetrics.onPromptEnd(sessionId, stopReason, finalTokens)
    return {
      kind: 'ok',
      result: {
        stopReason,
        tokens: finalTokens,
        models,
      },
    }
  }

  /**
   * Takes an `idle` snapshot as the active prompt's completion, or as a possible one.
   *
   * ACP v2 gives idle snapshots no turn identity and lets a repeated one carry the last stop
   * reason, so a repeat of the pre-prompt state reads the same as a peer that omits `running` and
   * fails the same way twice. Such an idle is kept rather than dropped: `running` discards it, and
   * otherwise it ends the turn once the session stays quiet, so the turn never waits forever.
   */
  private noteIdle(
    sessionId: string,
    run: SessionRunState,
    active: ActivePrompt,
    update: IdleStateUpdate & { state: 'idle' },
    signature: string | null,
  ): void {
    const afterProgress =
      active.sawActive || active.sawActivity || (this.agy && run.agyTurnNotice !== null)
    // Without progress, an idle that names no stop reason does not claim to end anything.
    if (signature === null && !afterProgress) return

    const cancelledByUser = active.cancelRequested && IdleStateUpdate.isCancelled(update)
    const fresh = afterProgress || cancelledByUser || signature !== active.prePromptIdleSignature
    // The first certain completion wins; repeated snapshots must not replace its outcome.
    if (active.deferredIdle && (active.deferredIdle.quietMs === 0 || !fresh)) return
    active.deferredIdle = {
      update,
      receivedAt: performance.now(),
      afterProgress,
      quietMs: fresh ? 0 : REPEATED_IDLE_QUIET_MS,
    }
    this.settleDeferredIdle(sessionId, run, active)
  }

  /** Records foreground output, which casts doubt on a buffered idle that came before any. */
  private noteForegroundActivity(
    sessionId: string,
    run: SessionRunState,
    active: ActivePrompt,
    update: SessionUpdate,
  ): void {
    active.sawActivity = true
    const deferred = active.deferredIdle
    if (!deferred || deferred.afterProgress) return
    // A tool call's end is a trailing update, not a sign that the turn is only starting.
    if (deferred.quietMs === 0 && isTerminalToolCallUpdate(update)) return
    deferred.quietMs = ACTIVITY_AFTER_IDLE_QUIET_MS
    this.settleDeferredIdle(sessionId, run, active)
  }

  /** Ends the turn with its buffered idle once `session/prompt` was accepted, at once or when quiet. */
  private settleDeferredIdle(sessionId: string, run: SessionRunState, active: ActivePrompt): void {
    clearTimeout(active.settleTimer)
    const deferred = active.deferredIdle
    if (!active.accepted || !deferred || run.activePrompt !== active) return
    const settle = (): void => {
      if (run.activePrompt !== active) return
      run.activePrompt = null
      active.deferredIdle = null
      this.settleActive(active, this.idleOutcome(sessionId, deferred.update, deferred.receivedAt))
    }
    if (deferred.quietMs === 0) settle()
    else active.settleTimer = setTimeout(settle, deferred.quietMs)
  }

  private settleActive(active: ActivePrompt, outcome: IdleOutcome): void {
    if (outcome.kind === 'error') active.reject(outcome.error)
    else active.resolve(outcome.result)
  }

  private emitBackground(sessionId: string, run: SessionRunState, items: readonly unknown[]): void {
    const target = this.targets.get(sessionId)
    if (!target) return
    const now = Date.now()
    const tasks: BackgroundTaskView[] = []
    for (const raw of items) {
      if (typeof raw !== 'object' || raw === null) continue
      const item = raw as {
        type?: unknown
        terminalId?: unknown
        toolCallId?: unknown
        sessionId?: unknown
      }
      if (item.type === 'terminal' && typeof item.terminalId === 'string') {
        const term = this.terminals.get(sessionId, item.terminalId)
        const cancelable = run.cancelableTerminals.has(item.terminalId)
        tasks.push({
          id: `term:${item.terminalId}`,
          kind: 'shell',
          title: term?.command ?? item.terminalId,
          ...(term?.command ? { command: term.command } : {}),
          status: term?.exitStatus ? 'completed' : 'running',
          startedAt: term?.startedAt ?? now,
          endedAt: term?.endedAt ?? null,
          summary: null,
          stopCapability: cancelable ? 'native' : 'none',
          outputReadable: true,
        })
      } else if (item.type === 'tool_call' && typeof item.toolCallId === 'string') {
        const entryId = findToolEntryId(target.context(), item.toolCallId) ?? `t:${item.toolCallId}`
        const title = run.toolTitles.get(item.toolCallId) ?? item.toolCallId
        const cancelable = run.cancelableTools.has(item.toolCallId)
        tasks.push({
          id: `tool:${item.toolCallId}`,
          kind: 'other',
          title,
          status: 'running',
          startedAt: now,
          endedAt: null,
          summary: null,
          ...(cancelable ? {} : { entryId }),
          stopCapability: cancelable ? 'native' : 'none',
          outputReadable: false,
        })
      }
    }
    const running = items.length > 0
    target.apply({
      patches: [],
      effects: [
        { kind: 'tasks', tasks },
        { kind: 'backgroundRunning', running, listed: true },
      ],
    })
  }

  register(sessionId: string, target: SessionTarget): void {
    this.targets.set(sessionId, target)
    this.unregistered.delete(sessionId)
    if (this.droid) this.droidConfig.onTargetRegistered(sessionId)
    const run = this.runOf(sessionId)
    if (run.setupCommands !== null) {
      const commands = run.setupCommands
      run.setupCommands = null
      target.apply({
        patches: [{ op: 'session.update', changes: { commands } }],
        effects: [],
      })
    }
    const early = this.pending.get(sessionId)
    if (!early) return
    this.pending.delete(sessionId)
    this.cancelTraces.delete(sessionId)
    this.acpMetrics.forget(sessionId)
    for (const update of early.updates) {
      this.deliverToTarget(sessionId, update, target, run)
    }
  }

  unregister(sessionId: string, target?: SessionTarget, options?: { unload?: boolean }): void {
    if (target && this.targets.get(sessionId) !== target) return
    this.targets.delete(sessionId)
    if (options?.unload) return
    this.pending.delete(sessionId)
    this.cancelTraces.delete(sessionId)
    this.acpMetrics.forget(sessionId)
    this.agyStreamRetry?.forget(sessionId)
    this.agySystemStrippers.delete(sessionId)
    this.agyReplayCompaction.reset(sessionId)
    this.sessionProcesses.delete(sessionId)
    this.agySkillCwds.delete(sessionId)
    this.agyMcpServers.delete(sessionId)
    this.agyRawCommands.delete(sessionId)
    this.agyRestart.forget(sessionId)
    this.muted.delete(sessionId)
    this.codebuddyUnsyncedModels.delete(sessionId)
    this.codebuddySyncedModels.delete(sessionId)
    this.codebuddySyncInFlight.delete(sessionId)
    this.droidConfig.forgetSession(sessionId)
    this.unregistered.add(sessionId)
    if (this.unregistered.size > CLOSED_SESSIONS) {
      this.unregistered.delete(this.unregistered.values().next().value!)
    }
  }

  reopen(sessionId: string): void {
    this.unregistered.delete(sessionId)
  }

  rootOf(id: string): string {
    return this.targets.has(id) ? id : (this.subagentParents.get(id) ?? id)
  }

  get closed(): Promise<void> {
    return this.connection.closed
  }

  get isClosed(): boolean {
    return this.connection.signal.aborted
  }

  get systemPromptAppend(): boolean {
    return this.supportsSystemPrompt
  }

  get reportsBack(): boolean {
    return true
  }

  close(): void {
    this.cancelTraces.clear()
    this.cursorBooleanSelects.clear()
    this.agyConfigs.clear()
    this.agyPoisonedSessions.clear()
    this.fullAccessSessions.clear()
    this.modeOptionIds.clear()
    this.sessionProcesses.clear()
    this.agySkillCwds.clear()
    this.agyMcpServers.clear()
    this.agySkillNames.clear()
    this.agySkillScans.clear()
    this.agyRawCommands.clear()
    this.agyStreamRetry?.stop()
    this.agySystemStrippers.clear()
    this.agyReplayCompaction.clear()
    this.agyRestart.clear()
    this.muted.clear()
    this.codebuddyUnsyncedModels.clear()
    this.codebuddySyncedModels.clear()
    this.codebuddySyncInFlight.clear()
    this.droidConfig.clear()
    this.acpMetrics.stop()
    this.terminals.clearAll()
    this.connection.close()
    this.transport.close()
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

  private recordSessionProcess(sessionId: string, meta: unknown): void {
    if (typeof meta !== 'object' || meta === null) return
    const raw = (meta as Record<string, unknown>)['sh.kettu/session-process']
    if (typeof raw !== 'object' || raw === null) return
    const { pid, startedAt } = raw as { pid?: unknown; startedAt?: unknown }
    if (
      typeof pid === 'number' &&
      Number.isInteger(pid) &&
      pid > 0 &&
      typeof startedAt === 'number' &&
      Number.isFinite(startedAt) &&
      startedAt > 0
    ) {
      this.sessionProcesses.set(sessionId, { pid, startedAt })
    }
  }

  private sessionProcessRoot(sessionId: string): ProcessId | undefined {
    return (
      this.sessionProcesses.get(sessionId) ??
      this.sessionProcesses.get(this.rootOf(sessionId)) ??
      this.hooks.process
    )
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
    for (const [otherId, otherRun] of this.runs) {
      if (otherId === sessionId) continue
      if (otherRun.activePrompt || otherRun.state === 'running') {
        if (this.sessionProcessRoot(otherId)?.pid === pid) return true
      }
    }
    return false
  }

  private deliverModelRetry(sessionId: string, effect: ModelRetryEffect): void {
    if (this.isClosed) return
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

  private classifyRpcError(code: number | null, message: string, data: unknown): AgentRequestError {
    const errorLike = { message, data }
    const moved = this.hooks.movedAccounts
    if (moved?.refusal.test(message)) {
      this.hooks.accountRefused?.()
      return new AgentRequestError('agent_error', t(moved.refused), code, {
        movedTo: moved.to,
        refusal: message,
      })
    }
    if (this.hooks.agentId && harnessOf(this.hooks.agentId) === 'antigravity') {
      const refreshError = agyRefreshFailureText(errorLike)
      if (refreshError !== null) {
        return new AgentRequestError(
          'auth_required',
          t('agent.antigravityTokenRefreshFailed', {
            agent: this.hooks.name ?? 'Google Antigravity',
            detail: refreshError.slice(0, 180),
          }),
          code,
          data,
        )
      }
      const mediaBudgetError = agyInlineMediaBudgetErrorText(errorLike, {
        agent: this.hooks.name,
        version: this.version,
      })
      if (mediaBudgetError !== null) {
        return new AgentRequestError('agent_error', mediaBudgetError, code, data)
      }
      const transientError = agyTransientNetworkText(errorLike)
      if (transientError !== null) {
        return new AgentRequestError('agent_error', transientError, code, data)
      }
    }
    if (code === AUTH_REQUIRED) {
      const formatted = formatRpcErrorMessage(errorLike)
      if (isTransientOrProxyNetworkError(errorLike) || isTransientOrProxyNetworkError(formatted)) {
        return new AgentRequestError('agent_error', formatted, code, data)
      }
      return new AgentRequestError('auth_required', formatted, code, data)
    }
    if (this.hooks.agentId && harnessOf(this.hooks.agentId) === 'glm') {
      const missingKey = glmMissingKeyText(errorLike)
      if (missingKey !== null) {
        return new AgentRequestError('auth_required', missingKey, code, data)
      }
    }
    return new AgentRequestError('agent_error', routerText(errorLike), code, data)
  }

  private toError(error: unknown): AgentRequestError {
    if (error instanceof AgentRequestError) return error
    if (error instanceof RequestError) {
      return this.classifyRpcError(error.code, error.message, error.data)
    }
    if (this.connection.signal.aborted) {
      return new AgentRequestError('closed', 'The agent connection closed')
    }
    return new AgentRequestError('agent_error', (error as Error)?.message ?? String(error))
  }

  async initialize(appVersion: string, signal?: AbortSignal): Promise<AgentInit> {
    const init: InitializeResponse = await this.call(() =>
      this.connection.agent.request(
        methods.agent.initialize,
        {
          protocolVersion: PROTOCOL_VERSION,
          info: { name: 'Kettu', title: 'Kettu', version: appVersion },
          capabilities: v2ClientCapabilities(this.hooks.agentId),
        },
        signal ? { cancellationSignal: signal } : undefined,
      ),
    )
    if (init.protocolVersion !== 2) {
      throw new Error(
        t('agent.protocolVersion', {
          agent: this.hooks.name ?? t('agent.theAgent'),
          version: String(init.protocolVersion),
        }),
      )
    }
    const caps = init.capabilities ?? {}
    const session = caps.session ?? null
    const hasSession = session !== null
    const authMethods = (init.authMethods ?? []).map(mapV2AuthMethod)
    this.hasAuthMethods = authMethods.length > 0
    this.supportsAdditionalDirectories = session?.additionalDirectories != null
    this.supportsSystemPrompt = session?.systemPrompt != null
    this.mcpSupport = {
      stdio: session?.mcp?.stdio != null,
      http: session?.mcp?.http != null,
    }

    const canForkAtMessage =
      session?.fork != null &&
      (forksAtMessage(init.info) ||
        acpDeclaresForkAtMessage(session.fork, (caps as { _meta?: unknown })._meta ?? init._meta))
    const initialConfig = initModelConfig(init._meta, this.hooks.agentId)
    const result: AgentInit = {
      protocolVersion: init.protocolVersion,
      name: init.info.title ?? init.info.name ?? null,
      version: init.info.version ?? null,
      capabilities: {
        // Advertising `capabilities.session` commits the agent to list, resume (with replayFrom),
        // close, prompt, cancel and update as baseline methods.
        loadSession: hasSession,
        listSessions: hasSession,
        listAllSessions: hasSession,
        resumeSession: hasSession,
        closeSession: hasSession,
        deleteSession: session?.delete != null,
        forkSession: session?.fork != null,
        forkAtMessage: canForkAtMessage,
        ...(this.agy && canForkAtMessage ? { rewind: true } : {}),
        ownTitles: ownTitles(init.info),
        logout: this.hasAuthMethods,
        authStatus: caps.auth?.status != null,
        steering:
          (init._meta as { steering?: { supported?: unknown } } | null | undefined)?.steering
            ?.supported === true,
        additionalDirectories: this.supportsAdditionalDirectories,
        mcpHttp: this.mcpSupport.http,
        mcpSse: false,
        mcpStdio: this.mcpSupport.stdio,
        prompt: {
          image: session?.prompt?.image != null,
          audio: session?.prompt?.audio != null,
          embeddedContext: session?.prompt?.embeddedContext != null,
        },
      },
      authMethods,
      ...(initialConfig ? { initialConfig } : {}),
      raw: init.capabilities ?? null,
    }
    this.version = result.version
    if (this.agy) await this.readAgyConfigServers()
    this.canCloseSession = result.capabilities.closeSession
    this.canResumeSession = result.capabilities.resumeSession
    this.initCapabilities = {
      closeSession: result.capabilities.closeSession,
      deleteSession: result.capabilities.deleteSession,
    }
    this.applyRouterFlags(this.routerCapabilitiesMeta ?? init._meta)
    return result
  }

  private applyRouterCapabilities(params: unknown): void {
    if (typeof params !== 'object' || params === null || Array.isArray(params)) return
    const meta = params as Record<string, unknown>
    this.routerCapabilitiesMeta = meta
    if (this.initCapabilities === null) return
    this.applyRouterFlags(meta)
  }

  private applyRouterFlags(meta: unknown): void {
    this.fullAccess = this.agy && offersFullAccess(this.version, meta)
    this.codebuddyNoPersist = this.codebuddy && offersSessionFlag(meta, CODEBUDDY_NO_PERSIST_FLAG)
    this.agyAppDataDirRouting = this.agy && offersSessionArg(meta, AGY_APP_DATA_DIR_FLAG)
    if (this.initCapabilities !== null) {
      this.removal = hiddenRemoval(this.hooks.agentId, this.initCapabilities, this.version, meta)
    }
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
    for (const parentId of this.subagentParents.values()) {
      if (parentId === sessionId) return false
    }
    const dir =
      this.agyAppDataDirs.get(sessionId) ??
      (this.hooks.agyAppDataDir
        ? await this.hooks.agyAppDataDir(sessionId).catch(() => null)
        : null)
    const store =
      this.hooks.agyStore ??
      agyStore(
        this.hooks.agyGeminiDir
          ? agyStoreFileInGeminiDir(this.hooks.agyGeminiDir, dir ?? DEFAULT_AGY_APP_DATA_DIR)
          : agyStoreFile(this.hooks.home, dir ?? DEFAULT_AGY_APP_DATA_DIR),
      )
    try {
      const rows = await store([sessionId])
      return rows.length === 0
    } catch {
      return true
    }
  }

  /** 解析并缓存 Antigravity 会话所属的 `--app-data-dir`，必要时附带到路由器 `_meta`。 */
  private async agySessionArgsMeta(
    sessionId: string,
    reuseCached = false,
  ): Promise<Record<string, unknown> | undefined> {
    if (!this.agy) return undefined
    let dir: string | null = reuseCached ? (this.agyAppDataDirs.get(sessionId) ?? null) : null
    if (dir === null) {
      dir = this.hooks.agyAppDataDir
        ? await this.hooks.agyAppDataDir(sessionId).catch(() => null)
        : await resolveAgyAppDataDir(sessionId, this.hooks.home).catch(() => null)
    }
    if (dir === null) {
      dir = this.agyListedAppDataDirs.get(sessionId) ?? null
    }
    if (dir !== null && isSafeAgyAppDataDir(dir)) {
      this.agyAppDataDirs.set(sessionId, dir)
    } else {
      this.agyAppDataDirs.delete(sessionId)
      dir = null
    }
    if (!this.agyAppDataDirRouting || dir === null || dir === DEFAULT_AGY_APP_DATA_DIR) {
      return undefined
    }
    return { [SESSION_ARGS_META]: { [AGY_APP_DATA_DIR_FLAG]: dir } }
  }

  /** 记录 Antigravity 会话的审批模式选项，供上游 `session/fork` 省略 mode 时兜底沿用。 */
  private rememberAgyMode(sessionId: string, config: readonly ConfigOption[]): void {
    if (!this.agy) return
    const mode = config.find((option) => option.category === 'mode' && option.type === 'select')
    if (mode) this.agyModes.set(sessionId, mode)
  }

  /** 返回 Antigravity 会话当前已知的合并配置快照（优先以最新目标状态覆盖缓存）。 */
  private knownAgyConfig(sessionId: string): ConfigOption[] {
    const cached = this.agyConfigs.get(sessionId) ?? []
    const live = this.targets.get(sessionId)?.context().thread.session.config ?? []
    return mergePreservedConfig(cached, live)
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
      this.agyConfigs.set(sessionId, current)
      return current
    }
    if (!modelOption || isValidAgyModelId(modelOption.value)) {
      if (modelOption && isValidAgyModelId(modelOption.value)) {
        this.agyPoisonedSessions.delete(sessionId)
      }
      this.agyConfigs.set(sessionId, current)
      return current
    }
    const fallback = pickFallbackAgyModel(modelOption, options.preferredModel)
    if (fallback === null) {
      this.agyPoisonedSessions.add(sessionId)
      this.hooks.log(
        'warn',
        `agy session ${sessionId} reported invalid model (${JSON.stringify(modelOption.value)}) with no valid fallback choice`,
      )
      this.agyConfigs.set(sessionId, current)
      return current
    }
    if (!options.applyRemote) {
      current = withAgyModelValue(current, modelOption.id, fallback)
      this.agyPoisonedSessions.delete(sessionId)
      this.agyConfigs.set(sessionId, current)
      return current
    }
    this.hooks.log(
      'warn',
      `agy session ${sessionId} reported invalid model (${JSON.stringify(modelOption.value)}); falling back to ${fallback}`,
    )
    try {
      const updated = await this.setConfigOption(sessionId, modelOption.id, fallback)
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
    this.agyConfigs.set(sessionId, current)
    return current
  }

  private async reattachAgyAfterServerRestart(
    sessionId: string,
    isAborted?: () => boolean,
  ): Promise<void> {
    if (!this.agy) return
    const run = this.runOf(sessionId)
    await runAgyV2RestartReattach({
      sessionId,
      restart: this.agyRestart,
      muted: this.muted,
      canResume: this.canResumeSession,
      isClosed: () => this.isClosed,
      isUnregistered: () => this.unregistered.has(sessionId),
      isAborted,
      previousConfig: this.knownAgyConfig(sessionId),
      log: this.hooks.log,
      setReplaying: (on) => {
        run.replay = on ? { expected: true, sawComplete: false } : null
      },
      onReplayFinally: () => this.finishAgySystem(sessionId, this.targets.get(sessionId), 'replay'),
      closeOrphan: () => {
        if (!this.isClosed && this.canCloseSession) {
          void this.connection.agent
            .request(methods.agent.session.close, { sessionId })
            .catch(() => {})
        }
      },
      buildBaseMeta: async (opened) => ({
        ...(sessionMeta(this.hooks.agentId, opened.options) ?? {}),
        ...((await this.agySessionArgsMeta(sessionId, true)) ?? {}),
      }),
      wantsFullAccess: (opened) =>
        this.fullAccess &&
        !opened.options.hidden &&
        (this.fullAccessSessions.get(sessionId) === true || opened.options.fullAccess === true),
      requestResume: (opened, replay, meta) => {
        const servers = v2McpServers(opened.options.mcpServers, this.mcpSupport)
        return this.call(() =>
          this.connection.agent.request(methods.agent.session.resume, {
            sessionId,
            cwd: opened.cwd,
            ...this.extraDirectories(opened.options),
            ...(servers.length > 0 ? { mcpServers: servers } : {}),
            ...(replay ? { replayFrom: { type: 'start' as const } } : {}),
            ...(meta ? { _meta: meta } : {}),
          }),
        )
      },
      applyOption: (id, value) => this.setConfigOption(sessionId, id, value),
      ensureModel: (cfg, preferredModel) =>
        this.ensureAgyModelForSession(sessionId, cfg, { applyRemote: true, preferredModel }),
      applyReattached: async (opened, response, restoreConfig) => {
        this.recordSessionProcess(sessionId, response._meta)
        this.rememberAgyMcpServers(sessionId, opened.options)
        this.recordAndApplySetupCommands(sessionId, response.availableCommands)
        const config = await restoreConfig(this.mapConfig(response.configOptions))
        this.agyConfigs.set(sessionId, config)
        this.rememberAgyMode(sessionId, config)
        this.syncFullAccessState(sessionId, config, 'preserve')
        if (config.length > 0) {
          this.targets.get(sessionId)?.apply({
            patches: [{ op: 'session.update', changes: { config } }],
            effects: [],
          })
        }
      },
    })
  }

  /** 在向 Antigravity 发送 `session/prompt` 前核验模型参数，避免透传空/占位 `plan model`。 */
  private async ensureAgyModelBeforePrompt(
    sessionId: string,
    isAborted?: () => boolean,
  ): Promise<void> {
    if (!this.agy) return
    const current = this.knownAgyConfig(sessionId)
    const modelOption = agyModelOptionOf(current)
    if (!modelOption || isValidAgyModelId(modelOption.value)) return
    const fallback = pickFallbackAgyModel(modelOption)
    if (fallback !== null) {
      try {
        const updated = await this.setConfigOption(sessionId, modelOption.id, fallback)
        if (this.isClosed || !this.runs.has(sessionId)) return
        const merged = mergePreservedConfig(current, updated)
        this.agyConfigs.set(sessionId, merged)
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
    const existing = this.codebuddySyncInFlight.get(sessionId)
    if (existing) return existing
    const pending = this.codebuddyUnsyncedModels.get(sessionId)
    if (!pending) return { status: 'synced', config: null }
    const run = (async (): Promise<CodebuddyModelSyncResult> => {
      try {
        const response = await this.call(() =>
          this.connection.agent.request(methods.agent.session.setConfigOption, {
            sessionId,
            configId: pending.optionId,
            type: 'id' as const,
            value: pending.value,
          }),
        )
        this.markCodebuddyModelSynced(sessionId)
        return { status: 'synced', config: this.mapConfig(response.configOptions) }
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
    })().finally(() => {
      if (this.codebuddySyncInFlight.get(sessionId) === run) {
        this.codebuddySyncInFlight.delete(sessionId)
      }
    })
    this.codebuddySyncInFlight.set(sessionId, run)
    return run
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
    isAborted?: () => boolean,
  ): Promise<void> {
    if (!this.codebuddy || !this.codebuddyUnsyncedModels.has(sessionId)) return
    for (let attempt = 0; attempt < 2; attempt++) {
      if (isAborted?.() || this.isClosed || !this.runs.has(sessionId)) return
      if (!this.codebuddyUnsyncedModels.has(sessionId)) return
      const outcome = await this.syncCodebuddyModel(sessionId)
      if (isAborted?.() || this.isClosed || !this.runs.has(sessionId)) return
      if (outcome.status === 'unsupported') return
      if (outcome.status === 'synced') {
        const updated = outcome.config
        if (!updated || updated.length === 0) return
        const target = this.targets.get(sessionId)
        if (!target) return
        const current = target.context().thread.session.config
        const merged = mergeConfig(current, updated)
        if (JSON.stringify(current) !== JSON.stringify(merged)) {
          target.apply({
            patches: [{ op: 'session.update', changes: { config: merged } }],
            effects: [],
          })
        }
        return
      }
      if (!this.codebuddyUnsyncedModels.has(sessionId)) return
      if (
        attempt === 0 &&
        !(outcome.error instanceof AgentRequestError && outcome.error.kind === 'auth_required')
      ) {
        continue
      }
      throw this.codebuddySyncError(outcome.model, outcome.error)
    }
  }

  private extraDirectories(
    options: SessionOptions,
  ): { additionalDirectories: string[] } | Record<string, never> {
    if (!this.supportsAdditionalDirectories || !options.additionalDirectories?.length) return {}
    return { additionalDirectories: [...options.additionalDirectories] }
  }

  /** The names of every MCP server configured for an agy session. */
  private agyMcpServersFor(sessionId: string): readonly string[] {
    return [
      ...new Set([
        ...(this.agyMcpServers.get(sessionId) ?? []),
        ...(this.agyMcpServers.get(this.rootOf(sessionId)) ?? []),
        ...this.agyConfigServers,
      ]),
    ]
  }

  /** Adds the servers agy's own configuration declares, which it runs beside Kettu's. */
  private async readAgyConfigServers(): Promise<boolean> {
    return (this.kettuMcpDisabled = await readAgyMcpState(this.hooks, this.agyConfigServers))
  }

  refreshKettuMcpDisabled(): Promise<boolean> {
    return this.agy ? this.readAgyConfigServers() : Promise.resolve(false)
  }

  private rememberAgyMcpServers(sessionId: string, options: SessionOptions): void {
    if (this.agy) this.agyMcpServers.set(sessionId, mcpServerNames(options))
  }

  private agySkillCwdOf(sessionId: string): string | undefined {
    let id: string | undefined = sessionId
    const seen = new Set<string>()
    while (id && !seen.has(id)) {
      seen.add(id)
      const cwd = this.agySkillCwds.get(id) ?? this.hiddenCwds.get(id)
      if (cwd !== undefined) return cwd
      id = this.subagentParents.get(id)
    }
    return undefined
  }

  private agySkillsForCwd(cwd: string): ReadonlySet<string> | undefined {
    return this.agySkillNames.get(cwd)?.names
  }

  private agySkillsFor(sessionId: string): ReadonlySet<string> | undefined {
    if (!this.agy) return undefined
    const cwd = this.agySkillCwdOf(sessionId)
    return cwd ? this.agySkillsForCwd(cwd) : undefined
  }

  private refreshAgySkillsIfStale(cwd: string): void {
    if (!this.agy || this.isClosed) return
    const cached = this.agySkillNames.get(cwd)
    if (cached && Date.now() - cached.scannedAt < AGY_V2_SKILL_SCAN_TTL_MS) return
    void this.ensureAgySkills(cwd)
  }

  private retagAgyCommands(cwd: string, names: ReadonlySet<string>): void {
    if (this.isClosed) return
    for (const [id, entry] of this.agyRawCommands) {
      if (entry.commands.length === 0) continue
      if (entry.skills === undefined && names.size === 0) continue
      if (sameSkillNameSet(entry.skills, names)) continue
      if (this.agySkillCwdOf(id) !== cwd) continue
      entry.skills = names
      this.applySetupCommands(
        id,
        mapV2Commands(entry.commands, names, this.hooks.stackableCommands),
      )
    }
  }

  private ensureAgySkills(cwd: string): Promise<ReadonlySet<string> | undefined> {
    if (!this.agy || this.isClosed) return Promise.resolve(undefined)
    const cached = this.agySkillNames.get(cwd)
    if (cached && Date.now() - cached.scannedAt < AGY_V2_SKILL_SCAN_TTL_MS) {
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

  /** Discovers disk skills for agy working directories and awaits completion before setup tagging. */
  private async trackAgySkills(
    sessionId: string,
    cwd: string,
    skillScan: Promise<ReadonlySet<string> | undefined> | null = null,
  ): Promise<void> {
    if (!this.agy || this.isClosed) return
    this.agySkillCwds.set(sessionId, cwd)
    const pending = skillScan ?? this.ensureAgySkills(cwd)
    let timer: ReturnType<typeof setTimeout> | null = null
    const names = await Promise.race([
      pending,
      new Promise<ReadonlySet<string> | undefined>((resolve) => {
        timer = setTimeout(() => resolve(this.agySkillsForCwd(cwd)), AGY_V2_SKILL_AWAIT_MS)
        timer.unref?.()
      }),
    ]).finally(() => {
      if (timer) clearTimeout(timer)
    })
    if (names) this.retagAgyCommands(cwd, names)
  }

  private recordAndApplySetupCommands(
    sessionId: string,
    availableCommands: readonly AvailableCommand[] | null | undefined,
  ): void {
    const skills = this.agySkillsFor(sessionId)
    if (this.agy) {
      if (availableCommands && availableCommands.length > 0) {
        this.agyRawCommands.set(sessionId, { commands: availableCommands, skills })
      } else {
        this.agyRawCommands.delete(sessionId)
      }
    }
    this.applySetupCommands(
      sessionId,
      mapV2Commands(availableCommands, skills, this.hooks.stackableCommands),
    )
  }

  private applySetupCommands(sessionId: string, commands: SlashCommand[]): void {
    const target = this.targets.get(sessionId)
    if (target) {
      target.apply({
        patches: [{ op: 'session.update', changes: { commands } }],
        effects: [],
      })
      this.runOf(sessionId).setupCommands = null
    } else {
      this.runOf(sessionId).setupCommands = commands
    }
  }

  private clearChildrenOf(parentId: string): void {
    for (const [childId, parent] of this.subagentParents) {
      if (parent === parentId) this.subagentParents.delete(childId)
    }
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
   * after `session/new` / `load` / `resume` / `fork`.
   */
  private finalizeSetupConfig(sid: string, config: ConfigOption[], options: SessionOptions): void {
    if (!options.hidden) {
      this.rememberAgyMode(sid, config)
      this.syncFullAccessState(sid, config, options.fullAccess === true ? 'enable' : 'clear')
    }
    this.noteCodebuddyUnsyncedModel(sid, config, options)
  }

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
      ...(this.droid ? { droid: this.droidConfig } : {}),
      getTarget: () => this.targets.get(sessionId),
      isBusy: () => {
        const r = this.runs.get(sessionId)
        return Boolean(r?.activePrompt || r?.pendingPrompt || r?.agentTurnActive)
      },
      setModel: (optionId, model) => this.setConfigOption(sessionId, optionId, model),
      log: (level, message) => this.hooks.log(level, message),
    })
  }

  async newSession(cwd: string, options: SessionOptions = {}): Promise<OpenedSession> {
    this.refuseDriverProvider(options)
    const baseMeta = sessionMeta(this.hooks.agentId, options)
    const meta =
      this.codebuddyNoPersist && options.hidden !== undefined
        ? { ...baseMeta, [SESSION_FLAG_META]: true }
        : baseMeta
    const servers = v2McpServers(options.mcpServers, this.mcpSupport)
    const skillScan = this.agy ? this.ensureAgySkills(cwd) : null
    const response = await this.withCursorWorkspaceTrust(cwd, options, () =>
      this.withCrowMcpDiagnostic(() =>
        this.call(() =>
          this.connection.agent.request(methods.agent.session.new, {
            cwd,
            ...this.extraDirectories(options),
            ...(servers.length > 0 ? { mcpServers: servers } : {}),
            ...(this.supportsSystemPrompt && options.systemPromptAppend
              ? {
                  systemPrompt: {
                    mode: 'append' as const,
                    content: [{ type: 'text' as const, text: options.systemPromptAppend }],
                  },
                }
              : {}),
            ...(meta ? { _meta: meta } : {}),
          }),
        ),
      ),
    )
    this.recordSessionProcess(response.sessionId, response._meta)
    this.rememberAgyMcpServers(response.sessionId, options)
    if (this.agy && !options.hidden) {
      this.agyRestart.rememberOpened(response.sessionId, cwd, options)
    }
    if (options.hidden) {
      this.hiddenCwds.set(response.sessionId, cwd)
      if (!this.hiddenSessions) this.unprompted.add(response.sessionId)
      if (this.agy) this.agyHidden.add(response.sessionId)
    }
    // In v2, setup responses carry the authoritative `availableCommands` (omitted means none).
    await this.trackAgySkills(response.sessionId, cwd, skillScan)
    this.recordAndApplySetupCommands(response.sessionId, response.availableCommands)
    const ensuredConfig = await this.ensureAgyModelForSession(
      response.sessionId,
      this.mapConfig(response.configOptions, response.sessionId, options),
      {
        applyRemote: options.hidden !== 'options' && options.hidden !== 'limits',
        requireModelOption: !options.hidden,
      },
    )
    const config = await this.openedProviderModel(response.sessionId, ensuredConfig, options)
    this.finalizeSetupConfig(response.sessionId, config, options)
    return {
      sessionId: response.sessionId,
      config,
      ...this.droidConfig.levelsFor(this.droid, response.configOptions, response.sessionId),
    }
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
  ): Promise<SessionSetup> {
    this.refuseDriverProvider(options)
    const agyStoreMeta = this.agy ? await this.agySessionArgsMeta(sessionId) : undefined
    const mergedMeta = {
      ...(sessionMeta(this.hooks.agentId, options) ?? {}),
      ...(agyStoreMeta ?? {}),
    }
    const meta = Object.keys(mergedMeta).length > 0 ? mergedMeta : undefined
    const servers = v2McpServers(options.mcpServers, this.mcpSupport)
    this.clearChildrenOf(sessionId)
    const run = this.runOf(sessionId)
    run.lastIdleSignature = null
    run.backgroundToolCalls.clear()
    run.replay = { expected: true, sawComplete: false }
    if (this.droid) this.droidConfig.noteSessionOptions(sessionId, options)
    const hadSkillCwd = this.agySkillCwds.has(sessionId)
    if (this.agy) {
      this.agySkillCwds.set(sessionId, cwd)
      this.rememberAgyMcpServers(sessionId, options)
      if (options.afterCleanIdleRelease === true) this.agyRestart.armCleanResume(sessionId)
    }
    const skillScan = this.agy ? this.ensureAgySkills(cwd) : null
    let response
    try {
      response = await this.withCursorWorkspaceTrust(cwd, options, () =>
        this.withCrowMcpDiagnostic(() =>
          this.call(() =>
            this.connection.agent.request(methods.agent.session.resume, {
              sessionId,
              cwd,
              ...this.extraDirectories(options),
              ...(servers.length > 0 ? { mcpServers: servers } : {}),
              replayFrom: { type: 'start' },
              ...(meta ? { _meta: meta } : {}),
            }),
          ),
        ),
      )
    } catch (error) {
      this.agyRestart.clearCleanResume(sessionId)
      if (!hadSkillCwd) {
        this.agySkillCwds.delete(sessionId)
        this.agyMcpServers.delete(sessionId)
      }
      throw error
    } finally {
      this.finishAgySystem(sessionId, this.targets.get(sessionId), 'replay')
      const replay = run.replay
      run.replay = null
      if (replay?.expected && !replay.sawComplete && !this.isClosed) {
        this.hooks.log('warn', `ACP v2 replay for ${sessionId} ended without replay_complete`)
      }
    }
    this.recordSessionProcess(sessionId, response._meta)
    if (this.agy) {
      this.agyRestart.clearReattach(sessionId)
      if (!options.hidden) this.agyRestart.rememberOpened(sessionId, cwd, options)
    }
    await this.trackAgySkills(sessionId, cwd, skillScan)
    this.recordAndApplySetupCommands(sessionId, response.availableCommands)
    const ensuredConfig = await this.ensureAgyModelForSession(
      sessionId,
      this.mapConfig(response.configOptions, sessionId, options),
      { applyRemote: options.hidden !== 'options' && options.hidden !== 'limits' },
    )
    const config = await this.openedProviderModel(sessionId, ensuredConfig, options)
    this.finalizeSetupConfig(sessionId, config, options)
    return { config }
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
  ): Promise<SessionSetup> {
    this.refuseDriverProvider(options)
    const agyStoreMeta = this.agy ? await this.agySessionArgsMeta(sessionId, true) : undefined
    const meta = { ...(sessionMeta(this.hooks.agentId, options) ?? {}), ...(agyStoreMeta ?? {}) }
    const hasMeta = Object.keys(meta).length > 0
    const servers = v2McpServers(options.mcpServers, this.mcpSupport)
    this.clearChildrenOf(sessionId)
    const run = this.runOf(sessionId)
    run.lastIdleSignature = null
    run.backgroundToolCalls.clear()
    if (this.droid) this.droidConfig.noteSessionOptions(sessionId, options)
    const hadSkillCwd = this.agySkillCwds.has(sessionId)
    if (this.agy) {
      this.agySkillCwds.set(sessionId, cwd)
      this.rememberAgyMcpServers(sessionId, options)
      if (options.afterCleanIdleRelease === true) this.agyRestart.armCleanResume(sessionId)
    }
    const skillScan = this.agy ? this.ensureAgySkills(cwd) : null
    let response
    try {
      response = await this.withCursorWorkspaceTrust(cwd, options, () =>
        this.withCrowMcpDiagnostic(() =>
          this.call(() =>
            this.connection.agent.request(methods.agent.session.resume, {
              sessionId,
              cwd,
              ...this.extraDirectories(options),
              ...(servers.length > 0 ? { mcpServers: servers } : {}),
              ...(hasMeta ? { _meta: meta } : {}),
            }),
          ),
        ),
      )
    } catch (error) {
      this.agyRestart.clearCleanResume(sessionId)
      if (!hadSkillCwd) {
        this.agySkillCwds.delete(sessionId)
        this.agyMcpServers.delete(sessionId)
      }
      throw error
    }
    this.recordSessionProcess(sessionId, response._meta)
    if (this.agy) {
      this.agyRestart.clearReattach(sessionId)
      if (!options.hidden) this.agyRestart.rememberOpened(sessionId, cwd, options)
    }
    await this.trackAgySkills(sessionId, cwd, skillScan)
    this.recordAndApplySetupCommands(sessionId, response.availableCommands)
    const previousModel = this.agy
      ? agyModelOptionOf(this.knownAgyConfig(sessionId))?.value
      : undefined
    const ensuredConfig = await this.ensureAgyModelForSession(
      sessionId,
      this.mapConfig(response.configOptions, sessionId, options),
      {
        applyRemote: options.hidden !== 'options' && options.hidden !== 'limits',
        preferredModel: previousModel,
      },
    )
    const config = await this.openedProviderModel(sessionId, ensuredConfig, options)
    this.finalizeSetupConfig(sessionId, config, options)
    return { config }
  }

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
        // 拒绝隐藏分叉并交由上层降级，避免污染 IDE 历史记录。
        throw new SideQuestionUnsupported(
          'Antigravity hidden forks are only cleaned in the default antigravity-cli store',
        )
      }
    }
    const baseMeta = {
      ...(sessionMeta(this.hooks.agentId, options) ?? {}),
      ...(agyStoreMeta ?? {}),
      ...(point ? forkPointMeta(point) : {}),
    }
    const forkMeta = Object.keys(baseMeta).length > 0 ? baseMeta : undefined
    const servers = v2McpServers(options.mcpServers, this.mcpSupport)
    const open = (flagged: boolean) => {
      const sent = flagged ? { ...(forkMeta ?? {}), [SESSION_FLAG_META]: true } : forkMeta
      return this.withCursorWorkspaceTrust(cwd, options, () =>
        this.withCrowMcpDiagnostic(() =>
          this.call(() =>
            this.connection.agent.request(methods.agent.session.fork, {
              sessionId,
              cwd,
              ...this.extraDirectories(options),
              ...(servers.length > 0 ? { mcpServers: servers } : {}),
              ...(this.supportsSystemPrompt && options.systemPromptAppend && !options.hidden
                ? {
                    systemPrompt: {
                      mode: 'append' as const,
                      content: [{ type: 'text' as const, text: options.systemPromptAppend }],
                    },
                  }
                : {}),
              ...(sent ? { _meta: sent } : {}),
            }),
          ),
        ),
      )
    }
    const full = this.agy && this.fullAccess && options.fullAccess === true && !options.hidden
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
      // 带完全访问参数分叉失败时降级为普通 `session/fork`，由后续配置恢复流程兜底。
      this.hooks.log('warn', `agy did not fork with full access: ${(error as Error).message}`)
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
    this.recordSessionProcess(response.sessionId, response._meta)
    this.rememberAgyMcpServers(response.sessionId, options)
    if (this.agy && !options.hidden) {
      this.agyRestart.rememberOpened(response.sessionId, cwd, options)
    }
    if (options.hidden) this.hiddenCwds.set(response.sessionId, cwd)
    if (this.agy) {
      if (options.hidden) {
        this.agyHidden.add(response.sessionId)
        this.agyDirtyHidden.add(response.sessionId)
      } else if (agyStoreDir !== null) {
        this.agyAppDataDirs.set(response.sessionId, agyStoreDir)
      }
    }
    await this.trackAgySkills(response.sessionId, cwd, skillScan)
    this.recordAndApplySetupCommands(response.sessionId, response.availableCommands)
    const sourceModel = this.agy
      ? agyModelOptionOf(this.knownAgyConfig(sessionId))?.value
      : undefined
    let config = await this.openedProviderModel(
      response.sessionId,
      await this.ensureAgyModelForSession(
        response.sessionId,
        this.mapConfig(response.configOptions, response.sessionId, options),
        {
          applyRemote: options.hidden !== 'options' && options.hidden !== 'limits',
          preferredModel: sourceModel,
        },
      ),
      options,
    )
    if (
      this.agy &&
      !options.hidden &&
      !config.some((option) => option.category === 'mode' && option.type === 'select')
    ) {
      const sourceMode = this.agyModes.get(sessionId)
      if (sourceMode) {
        config = [...config, { ...sourceMode, value: HELD_MODE, pending: undefined }]
      }
    }
    this.finalizeSetupConfig(response.sessionId, config, options)
    return {
      sessionId: response.sessionId,
      config,
      ...this.droidConfig.levelsFor(this.droid, response.configOptions, response.sessionId),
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
    const run = this.runs.get(sessionId)
    if (run?.pendingPrompt) {
      const pending = run.pendingPrompt
      run.pendingPrompt = null
      pending.cancel()
    }
    if (run?.activePrompt) {
      const active = run.activePrompt
      run.activePrompt = null
      clearTimeout(active.settleTimer)
      active.resolve({ stopReason: 'cancelled', tokens: null, models: [] })
    }
    this.runs.delete(sessionId)
    this.pending.delete(sessionId)
    this.hiddenCwds.delete(sessionId)
    this.acpMetrics.forget(sessionId)
    this.agyStreamRetry?.forget(sessionId)
    this.agySystemStrippers.delete(sessionId)
    this.agyReplayCompaction.reset(sessionId)
    this.sessionProcesses.delete(sessionId)
    this.agySkillCwds.delete(sessionId)
    this.agyMcpServers.delete(sessionId)
    this.agyRawCommands.delete(sessionId)
    this.agyRestart.forget(sessionId)
    this.muted.delete(sessionId)
    this.unprompted.delete(sessionId)
    this.agyHidden.delete(sessionId)
    this.fullAccessSessions.delete(sessionId)
    this.modeOptionIds.delete(sessionId)
    this.agyDirtyHidden.delete(sessionId)
    this.agyAppDataDirs.delete(sessionId)
    this.agyModes.delete(sessionId)
    this.agyConfigs.delete(sessionId)
    this.agyPoisonedSessions.delete(sessionId)
    this.codebuddyUnsyncedModels.delete(sessionId)
    this.codebuddySyncedModels.delete(sessionId)
    this.codebuddySyncInFlight.delete(sessionId)
    this.droidConfig.forgetSession(sessionId)
    this.terminals.clearSession(sessionId)
    this.clearChildrenOf(sessionId)
    this.gooseCalls.delete(sessionId)
    this.cancelTraces.delete(sessionId)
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

  private beginPendingPrompt(run: SessionRunState): {
    pending: PendingPrompt
    settled: Promise<'cancelled'>
  } {
    let resolveCancelled!: () => void
    let rejectClosed!: (error: unknown) => void
    const settled = new Promise<'cancelled'>((resolve, reject) => {
      resolveCancelled = () => resolve('cancelled')
      rejectClosed = reject
    })
    // Avoid unhandled rejections if connection close settles after preparation finishes.
    settled.catch(() => {})
    const pending: PendingPrompt = {
      cancelled: false,
      settled: false,
      cancel: () => {
        if (pending.settled) return
        pending.settled = true
        pending.cancelled = true
        resolveCancelled()
      },
      reject: (error) => {
        if (pending.settled) return
        pending.settled = true
        rejectClosed(error)
      },
    }
    run.pendingPrompt = pending
    return { pending, settled }
  }

  prompt(
    sessionId: string,
    prompt: readonly PromptBlock[],
    sent?: (ref: string) => void,
  ): Promise<PromptResult> {
    return this.runPrompt(sessionId, prompt, sent).finally(() => {
      if (this.droid) this.droidConfig.onPromptEnd(sessionId)
    })
  }

  private async runPrompt(
    sessionId: string,
    prompt: readonly PromptBlock[],
    sent?: (ref: string) => void,
  ): Promise<PromptResult> {
    if (this.unprompted.has(sessionId)) {
      throw new Error(`${this.hooks.name ?? 'The agent'}'s hidden sessions are never prompted`)
    }
    if (this.agy && this.agyHidden.has(sessionId)) this.agyDirtyHidden.add(sessionId)
    const run = this.runOf(sessionId)
    if (this.agy || (this.codebuddy && this.codebuddyUnsyncedModels.has(sessionId))) {
      const { pending, settled } = this.beginPendingPrompt(run)
      try {
        const prep = (
          this.agy
            ? this.reattachAgyAfterServerRestart(sessionId, () => pending.settled).then(() =>
                this.ensureAgyModelBeforePrompt(sessionId, () => pending.settled),
              )
            : this.ensureCodebuddyModelBeforePrompt(sessionId, () => pending.settled)
        ).then(() => 'ready' as const)
        // Avoid unhandled rejections if cancellation settles before an in-flight fallback fails.
        prep.catch(() => {})
        const outcome = await Promise.race([prep, settled])
        if (outcome !== 'ready' || pending.cancelled) {
          if (run.pendingPrompt === pending) run.pendingPrompt = null
          return { stopReason: 'cancelled', tokens: null, models: [] }
        }
      } catch (error) {
        if (run.pendingPrompt === pending) run.pendingPrompt = null
        if (pending.cancelled) {
          return { stopReason: 'cancelled', tokens: null, models: [] }
        }
        throw error
      }
      // Hand off synchronously to `run.activePrompt` with no await gap so `cancel()` always
      // sees either `pendingPrompt` or `activePrompt`.
      if (run.pendingPrompt === pending) run.pendingPrompt = null
    }
    this.cancelTraces.delete(sessionId)
    this.gooseCalls.delete(sessionId)
    this.acpMetrics.onPromptStart(sessionId)
    this.agyStreamRetry?.onPromptStart(sessionId)

    // If an agent-initiated foreground turn is already active, join it cleanly.
    if (run.agentTurnActive) {
      run.agentTurnActive = false
      run.agentTurnStartedAt = null
      this.targets.get(sessionId)?.apply({
        patches: [],
        effects: [{ kind: 'agentTurn', phase: 'joined' }],
      })
    } else if (this.agy) {
      const state = this.agySystemStrippers.get(sessionId)
      if (state) {
        state.stripper.beginTurn()
        state.messageId = null
      }
    }

    const promptStartedAt = Date.now()
    let resolveTurn!: (result: PromptResult) => void
    let rejectTurn!: (error: unknown) => void
    const turnDone = new Promise<PromptResult>((resolve, reject) => {
      resolveTurn = resolve
      rejectTurn = reject
    })
    // Avoid unhandled rejections if connection close settles `turnDone` while `session/prompt` fails.
    turnDone.catch(() => {})

    const alreadyActive = run.state === 'running' || run.state === 'requires_action'
    run.turn += 1
    const active: ActivePrompt = {
      turn: run.turn,
      accepted: false,
      sawActive: alreadyActive,
      sawActivity: false,
      cancelRequested: false,
      prePromptIdleSignature: run.lastIdleSignature,
      deferredIdle: null,
      settleTimer: undefined,
      resolve: resolveTurn,
      reject: rejectTurn,
    }
    run.agyTurnNotice = null
    run.activePrompt = active

    try {
      const response = await this.call(() =>
        this.connection.agent.request(methods.agent.session.prompt, {
          sessionId,
          prompt: v2ContentBlocks(prompt, this.agy),
          idempotencyKey: randomUUID(),
        }),
      )
      run.echoedUserMessages.add(response.messageId)
      sent?.(response.messageId)
      active.accepted = true
      this.settleDeferredIdle(sessionId, run, active)
    } catch (error) {
      this.finishAgySystem(sessionId, this.targets.get(sessionId), 'abort')
      if (run.activePrompt === active) run.activePrompt = null
      run.agyTurnNotice = null
      this.agyStreamRetry?.onPromptEnd(sessionId)
      if (this.agy && isAgyPoisonedModelError(error)) {
        this.agyPoisonedSessions.add(sessionId)
      }
      throw error
    }

    try {
      const result = await turnDone
      this.logCancelTiming(sessionId, { stopReason: result.stopReason, failed: false })
      return result
    } catch (error) {
      const resolved = await this.verifyAgyAuthError(this.toError(error), promptStartedAt)
      if (this.agy && isAgyPoisonedModelError(resolved)) {
        this.agyPoisonedSessions.add(sessionId)
      }
      this.logCancelTiming(sessionId, { stopReason: null, failed: true })
      throw resolved
    } finally {
      run.agyTurnNotice = null
      if (this.agy) this.agyRestart.clearCleanResume(sessionId)
      this.agyStreamRetry?.onPromptEnd(sessionId)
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
    const order: string[] = []
    const byId = new Map<string, string>()
    this.pending.delete(sessionId)
    this.cancelTraces.delete(sessionId)
    this.acpMetrics.forget(sessionId)
    const collector: V2HiddenCollector = {
      onUpdate: (update) => {
        if (
          SessionUpdate.isAgentMessageChunk(update) ||
          SessionUpdate.isAgentThoughtChunk(update) ||
          SessionUpdate.isAgentMessage(update)
        ) {
          options?.onActivity?.()
        }
        if (SessionUpdate.isAgentMessageChunk(update) && ContentBlock.isText(update.content)) {
          if (!byId.has(update.messageId)) {
            order.push(update.messageId)
            byId.set(update.messageId, update.content.text)
          } else {
            byId.set(update.messageId, byId.get(update.messageId)! + update.content.text)
          }
        } else if (SessionUpdate.isAgentMessage(update) && update.content !== undefined) {
          const content = (update.content ?? [])
            .map((block) => (ContentBlock.isText(block) ? block.text : ''))
            .join('')
          if (!byId.has(update.messageId)) order.push(update.messageId)
          byId.set(update.messageId, content)
        }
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
      // Some ACP harnesses abort the active turn and return an empty end_turn when a hidden
      // permission request receives reject_once. Retry once with a plain-text instruction so the
      // model can still answer without tools.
      if (
        collector.hadDenial &&
        !collector.cancelled &&
        !this.isClosed &&
        result.stopReason === 'end_turn' &&
        order.every((id) => (byId.get(id) ?? '').trim() === '')
      ) {
        const denied = [...collector.deniedTools]
        collector.hadDenial = false
        collector.deniedTools.clear()
        order.length = 0
        byId.clear()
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
      texts: order.map((id) => {
        const raw = byId.get(id) ?? ''
        return this.agy ? stripAgySystemMessage(raw) : raw
      }),
      tokens: totalTokens,
      model: totalModels[0]?.model ?? null,
      models: totalModels,
      durationMs,
      coldStartMs: null,
    }
  }

  async steer(
    sessionId: string,
    prompt: readonly PromptBlock[],
  ): Promise<'injected' | 'promptRequired'> {
    const run = this.runs.get(sessionId)
    if (!run || (!run.activePrompt && run.state !== 'running' && run.state !== 'requires_action')) {
      return 'promptRequired'
    }
    this.flushAgySystemBoundary(sessionId, this.targets.get(sessionId))
    const response = await this.call(() =>
      this.connection.agent.request(methods.agent.session.prompt, {
        sessionId,
        prompt: v2ContentBlocks(prompt, this.agy),
        idempotencyKey: randomUUID(),
      }),
    )
    this.flushAgySystemBoundary(sessionId, this.targets.get(sessionId))
    run.echoedUserMessages.add(response.messageId)
    return 'injected'
  }

  /** 输出 ACP v2 取消链路的关键阶段耗时打点（cancel 下发、ACP 响应、prompt 退出与收尾耗时）。 */
  private logCancelTiming(
    sessionId: string,
    outcome: { stopReason: PromptResult['stopReason'] | null; failed: boolean },
  ): void {
    const trace = this.cancelTraces.get(sessionId)
    if (!trace) return
    this.cancelTraces.delete(sessionId)
    const exitAt = performance.now()
    const cancelNotifyMs =
      trace.notifiedAt !== null ? v2ElapsedMs(trace.startedAt, trace.notifiedAt) : null
    const acpResponseMs =
      trace.responseAt !== null ? v2ElapsedMs(trace.startedAt, trace.responseAt) : null
    const promptExitMs = v2ElapsedMs(trace.startedAt, exitAt)
    const postResponseMs = trace.responseAt !== null ? v2ElapsedMs(trace.responseAt, exitAt) : null
    this.hooks.log('info', 'acp v2 cancel timing', {
      sessionId,
      cancelNotifyMs,
      acpResponseMs,
      promptExitMs,
      postResponseMs,
      stopReason: outcome.stopReason,
      failed: outcome.failed,
    })
  }

  async cancel(sessionId: string): Promise<void> {
    const collector = this.collectors.get(sessionId)
    if (collector) collector.cancelled = true
    this.finishAgySystem(sessionId, this.targets.get(sessionId), 'abort')
    const run = this.runs.get(sessionId)
    if (run?.pendingPrompt) {
      run.pendingPrompt.cancel()
      if (!run.agentTurnActive && run.state !== 'running' && run.state !== 'requires_action') {
        return
      }
    }
    if (run?.activePrompt) {
      run.activePrompt.cancelRequested = true
    }
    const trace: AcpV2CancelTrace = {
      startedAt: performance.now(),
      notifiedAt: null,
      responseAt: null,
    }
    this.cancelTraces.set(sessionId, trace)
    await this.call(() => this.connection.agent.notify(methods.agent.session.cancel, { sessionId }))
    trace.notifiedAt = performance.now()
  }

  async stopTask(sessionId: string, taskId: string): Promise<void> {
    const run = this.runs.get(sessionId)
    if (!run) {
      throw new AgentRequestError('agent_error', t('session.noBackgroundTask'))
    }
    if (taskId.startsWith('term:')) {
      const terminalId = taskId.slice('term:'.length)
      if (!run.cancelableTerminals.has(terminalId)) {
        throw new AgentRequestError(
          'agent_error',
          t('session.backgroundTaskNotStoppable', {
            agent: this.hooks.name ?? t('agent.theAgent'),
          }),
        )
      }
      await this.call(() =>
        this.connection.agent.request(methods.agent.terminal.cancel, { sessionId, terminalId }),
      )
      return
    }
    if (taskId.startsWith('tool:')) {
      const toolCallId = taskId.slice('tool:'.length)
      if (!run.cancelableTools.has(toolCallId)) {
        throw new AgentRequestError(
          'agent_error',
          t('session.backgroundTaskNotStoppable', {
            agent: this.hooks.name ?? t('agent.theAgent'),
          }),
        )
      }
      await this.call(() =>
        this.connection.agent.request(methods.agent.toolCall.cancel, { sessionId, toolCallId }),
      )
      return
    }
    throw new AgentRequestError('agent_error', t('session.noBackgroundTask'))
  }

  async taskOutput(
    sessionId: string,
    taskId: string,
  ): Promise<{ output: string; truncated: boolean }> {
    if (taskId.startsWith('term:')) {
      const terminalId = taskId.slice('term:'.length)
      const tail = this.terminals.readTail(sessionId, terminalId)
      if (tail) return tail
    }
    return { output: '', truncated: false }
  }

  async taskLog(
    sessionId: string,
    taskId: string,
    options?: { maxBytes?: number; beforeOffset?: number },
  ): Promise<import('@shared/agent-host').TaskLogResult> {
    if (taskId.startsWith('term:')) {
      const terminalId = taskId.slice('term:'.length)
      const slice = this.terminals.readLogSlice(sessionId, terminalId, options)
      if (slice) return slice
    }
    return {
      output: '',
      startOffset: 0,
      endOffset: 0,
      totalBytes: 0,
      hasEarlier: false,
    }
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    // Dedicated `session/set_mode` was removed in v2; route to the mode config option instead.
    const config = this.targets.get(sessionId)?.context().thread.session.config ?? []
    const option = config.find((item) => item.category === 'mode')
    await this.setConfigOption(
      sessionId,
      option?.id ?? this.modeOptionIds.get(sessionId) ?? 'mode',
      modeId,
    )
  }

  async setConfigOption(
    sessionId: string,
    optionId: string,
    value: string | boolean,
  ): Promise<ConfigOption[]> {
    const isAgyModelSwitch =
      this.agy && isAgyModelOptionId(optionId, this.knownAgyConfig(sessionId))
    if (isAgyModelSwitch && !isValidAgyModelId(value)) {
      throw new AgentRequestError(
        'agent_error',
        t('antigravity.model.invalid', { model: String(value) }),
      )
    }
    const knownConfig = this.targets.get(sessionId)?.context().thread.session.config ?? []
    const isModeSwitch =
      optionId === 'mode' ||
      this.modeOptionIds.get(sessionId) === optionId ||
      knownConfig.some((option) => option.id === optionId && option.category === 'mode') ||
      (this.agy &&
        (this.agyModes.get(sessionId)?.id === optionId ||
          this.knownAgyConfig(sessionId).some(
            (option) => option.id === optionId && option.category === 'mode',
          )))
    const isCodebuddyModelSwitch =
      this.codebuddy &&
      typeof value === 'string' &&
      (optionId === 'model' ||
        this.codebuddyUnsyncedModels.get(sessionId)?.optionId === optionId ||
        knownConfig.some((option) => option.id === optionId && option.category === 'model'))
    if (isCodebuddyModelSwitch) {
      const syncing = this.codebuddySyncInFlight.get(sessionId)
      if (syncing) await syncing.catch(() => {})
    } else if (
      this.codebuddy &&
      this.codebuddyUnsyncedModels.has(sessionId) &&
      isCodebuddyModelDependentOption(optionId, knownConfig)
    ) {
      await this.syncCodebuddyModel(sessionId)
    }
    const wireValue = this.cursor
      ? encodeCursorConfigValue(optionId, value, this.cursorBooleanSelects)
      : value
    let response
    try {
      response = await this.call(() =>
        this.connection.agent.request(
          methods.agent.session.setConfigOption,
          typeof wireValue === 'boolean'
            ? { sessionId, configId: optionId, type: 'boolean' as const, value: wireValue }
            : { sessionId, configId: optionId, type: 'id' as const, value: wireValue },
        ),
      )
    } catch (error) {
      if (isAgyModelSwitch && isAgyPoisonedModelError(error)) {
        this.agyPoisonedSessions.add(sessionId)
      }
      throw error
    }
    if (isCodebuddyModelSwitch) {
      this.markCodebuddyModelSynced(sessionId)
    }
    let mapped = this.mapConfig(response.configOptions, sessionId)
    if (this.agy) {
      if (isAgyModelSwitch) {
        const { config: clampedConfig, clamped } = clampConfigThoughtLevel(mapped)
        if (clamped) {
          try {
            const effortRes = await this.call(() =>
              this.connection.agent.request(methods.agent.session.setConfigOption, {
                sessionId,
                configId: clamped.id,
                type: 'id' as const,
                value: clamped.value,
              }),
            )
            mapped = clampConfigThoughtLevel(this.mapConfig(effortRes.configOptions)).config
          } catch {
            mapped = clampedConfig
          }
        }
      }
      const prevCached = this.agyConfigs.get(sessionId) ?? []
      const baseCached = isAgyModelSwitch
        ? prevCached.filter((option) => option.category !== 'thought_level')
        : prevCached
      const merged = mergePreservedConfig(baseCached, mapped)
      this.agyConfigs.set(sessionId, merged)
      const modelOption = agyModelOptionOf(merged)
      if (modelOption && isValidAgyModelId(modelOption.value)) {
        this.agyPoisonedSessions.delete(sessionId)
      }
    }
    const fullAccessFallback =
      typeof value === 'string' && isFullAccessMode(value, this.hooks.agentId)
        ? 'enable'
        : isModeSwitch
          ? 'disable'
          : 'preserve'
    this.syncFullAccessState(sessionId, mapped, fullAccessFallback)
    return mapped
  }

  private syncFullAccessState(
    sessionId: string,
    config: readonly ConfigOption[],
    fallback: 'enable' | 'disable' | 'clear' | 'preserve' = 'preserve',
  ): void {
    const modeOption = config.find(
      (option) => option.category === 'mode' && option.type === 'select',
    )
    if (modeOption && typeof modeOption.value === 'string') {
      this.modeOptionIds.set(sessionId, modeOption.id)
      this.fullAccessSessions.set(sessionId, isFullAccessMode(modeOption.value, this.hooks.agentId))
      return
    }
    if (fallback === 'enable') this.fullAccessSessions.set(sessionId, true)
    else if (fallback === 'disable') this.fullAccessSessions.set(sessionId, false)
    else if (fallback === 'clear') this.fullAccessSessions.delete(sessionId)
  }

  private isSessionFullAccess(sessionId: string, target: SessionTarget): boolean {
    const direct = this.fullAccessSessions.get(sessionId)
    if (direct !== undefined) return direct
    const rootId = this.rootOf(sessionId)
    if (rootId !== sessionId) {
      const root = this.fullAccessSessions.get(rootId)
      if (root !== undefined) return root
    }
    const config = target.context().thread.session.config
    const modeOption = config.find(
      (option) => option.category === 'mode' && option.type === 'select',
    )
    return (
      typeof modeOption?.value === 'string' &&
      isFullAccessMode(modeOption.value, this.hooks.agentId)
    )
  }

  isAgySessionPoisoned(sessionId: string): boolean {
    return this.agy && this.agyPoisonedSessions.has(sessionId)
  }

  async authenticate(methodId: string, client?: SignInClient): Promise<void> {
    if (!this.hasAuthMethods) return
    const options = client
      ? { cancellationSignal: client.signal, stopWaitingOnCancel: true }
      : undefined
    const request = (meta?: Record<string, unknown>) =>
      this.call(() =>
        this.connection.agent.request(
          methods.agent.auth.login,
          meta ? { methodId, _meta: meta } : { methodId },
          options,
        ),
      )
    this.signIn = client ?? null
    try {
      if (methodId !== DELEGATED_SIGN_IN || !client) {
        await request()
        return
      }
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

  async logout(): Promise<void> {
    if (!this.hasAuthMethods) return
    await this.call(() => this.connection.agent.request(methods.agent.auth.logout, {}))
  }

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
    if (removal === 'close' || removal === 'close-unprompted' || removal === 'close-and-clean') {
      await this.closeSession(sessionId).catch(failed)
      return
    }
    await this.deleteSession(sessionId).catch(failed)
    for (const delay of removal === 'delete-again' ? DELETE_AGAIN_MS : []) {
      setTimeout(() => void this.deleteSession(sessionId).catch(failed), delay).unref()
    }
  }
}

/** Cache lifetime for disk-scanned agy skill names before re-scanning for newly installed plugins. */
const AGY_V2_SKILL_SCAN_TTL_MS = 30_000
/** Upper bound for awaiting a local agy disk skill scan before falling back to async re-tagging. */
const AGY_V2_SKILL_AWAIT_MS = 2_000

function sameSkillNameSet(a: ReadonlySet<string> | undefined, b: ReadonlySet<string>): boolean {
  if (!a || a.size !== b.size) return false
  for (const item of b) {
    if (!a.has(item)) return false
  }
  return true
}

export type V2AgentId = AgentId
