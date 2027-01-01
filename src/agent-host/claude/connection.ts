// A connection to Claude Code through the Claude Agent SDK, which runs in the agent host. Each open
// session is one SDK query with streaming input, and so one Claude Code process, spawned through
// the host so that it is recorded and stopped as the agent's own.

import type { ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { open, readdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { AgentAccount, ContextBreakdown, PlanLimit } from '@shared/agent-host'
import { carriedEffort } from '@shared/effort'
import { mcpCallOf } from '@shared/mcp-call'
import type { Platform } from '@shared/platform'
import type { ConfigOption, PendingElicitation, TokenTotals, ToolEntry } from '@shared/thread'
import { claudeGoesTo } from '../agent-gateway/config'
import { claudeModelsOn, type GatewayModelList } from '../agent-gateway/listing'
import {
  AgentRequestError,
  optionAnswer,
  RewindPointMissingError,
  SideQuestionUnsupported,
  type AgentConnection,
  type AgentInit,
  type AuthMethodInfo,
  type CollectedTurn,
  type CollectOptions,
  type FolderHooks,
  type ForkPoint,
  type ListedSession,
  type McpServer,
  type ModelTokens,
  type OpenedSession,
  type OwnTitles,
  type PermissionAnswer,
  type PromptBlock,
  type PromptOptions,
  type PromptResult,
  type RewindPoint,
  type RewoundSession,
  type SessionOptions,
  type SessionSetup,
  type SessionTarget,
  type SideAnswer,
  type SideAnswerEvents,
  type SideQuestion,
  type SideQuestionOverrides,
} from '../connection'
import type { HostedContext } from '../driver'
import { formFields, isWebUrl } from '../elicitation'
import { deleteEnv, getEnv, type Env } from '../find-command'
import { t } from '../i18n'
import { frontmatter } from '../marketplace/frontmatter'
import {
  addTokenTotals,
  firstUserMessage,
  isPreambleSummaryTitle,
  mergeConfig,
  previewContext,
  renamedByMessage,
  repeatsFirstMessage,
  titleWithoutAhead,
  toolEntryId,
  withoutAhead,
  type MapperContext,
  type MapperEffect,
  type MapperOutput,
} from '../session-updates'
import { isClaudeRowlessCall } from '../plan-tool'
import { SERVICE_NAME } from '../service-name'
import { GATEWAY_TOOL } from '../tool-gateway'
import { activeConfigModel, nativeSidePrompt, sideOverridesDiffer } from '../side-chat'
import { applyClaudeAnswerOverrides, resolvedClaudeAnswerModel } from './side-answer'
import { versionAtLeast } from '../versions'
import {
  autoCompactWindow,
  compactWindows,
  contextModelKey,
  hasOneMillionContextSuffix,
  resolveContextWindow,
  type CompactWindows,
  type ResolvedContextWindow,
} from './compact-window'
import {
  allowsBypassPermissions,
  availableModes,
  buildConfig,
  buildModelLevels,
  buildModelSpeeds,
  DEFAULT_EFFORT,
  DEFAULT_MODEL,
  defaultModeFromSettings,
  EFFORT_ENV,
  effortLevelsForModel,
  modelInfo,
  OPTION_IDS,
  resolveListedModel,
  settingsModel,
  startingEffort,
  type InheritedEffort,
  type SessionChoices,
} from './config'
import { LimitsSessionTracker } from './limits-session'
import { ClaudeMapper, mapCommands, MODE_OPTION_ID, SYNTHETIC_MODEL, type Delivery } from './mapper'
import {
  ANSWER_IN_REPLY,
  answeredMode,
  BUILD_MODES,
  CANCELLED,
  OTHER_ANSWER,
  pendingQuestions,
  permissionOptions,
  permissionResult,
  planResult,
  QUESTION_UNREADABLE,
  questionAnswers,
  questionOptions,
  QUESTIONS_SKIPPED,
  REJECTED,
} from './permissions'
import { linkedSkillsOff, ownItemsOff } from './own-items'
import { mcpPreToolUseMatcher, writeOptionHook } from './pre-tool-use'
import { leaveNote, noteHook } from './quiet-notes'
import { clearTurnTimers, preSteerResult, resumeTurnActivity } from './round-resume'
import { loseSteers, withdrawSteers } from './unread-steers'
import { findClaudeTranscript } from '../prompt-cache'
import { ReplayGate } from '../replay-pace'
import { claudeRequestError, isProviderKeyError } from './request-errors'
import { noteRetry, takeUncheckedRetry, type RetryState } from './refusal'
import { replayHistory } from './replay'
import { lastRunningTotal } from './running-total'
import { isOutsideStepAllowedPaths } from '../routines/scope'
import { applyEntrypoint, usesCustomClaudeEndpoint } from './entrypoint'
import { ignoreSdkCostOnOpen, isNonClaudeModel as nonClaude } from './result-usage'
import { removeFlagSettings, writeFlagSettings, writeMcpConfig } from './flag-settings'
import { applyHiddenUserSettings } from './hidden-settings'
import {
  buildForeignClaudeCompactWindowClear,
  buildOfficialClaudeIsolationEnv,
} from '../providers/adapters'
import { namedAsLaunched } from './model-rows'
import { RESOURCE_NOT_FOUND, startsAsNew } from './no-history'
import { folderHooks, heldEnv, heldHelpers } from './project-hooks'
import { declaredServers } from './project-mcp'
import {
  configuredClaudeAccount,
  effectiveClaudeEnv,
  hasClaudeAuthToken,
  hasCustomClaudeBaseUrl,
  listGatewayModels,
  mapAccount,
  mapAuthStatus,
  mapContextUsage,
  mapUsageLimits,
  readClaudeSettingsDir,
} from './reports'
import {
  chainForkedUuids,
  forkCut as transcriptForkCut,
  forkedFromSessions,
  forkedUuids,
  hasDirectRef,
  rewindCut,
  RewindPointMissing,
  type TranscriptRecord,
} from './rewind'
import { readTranscriptRecords, type ReadTranscriptOptions } from './transcript-stream'
import { titleGivenByUser } from './title-source'
import {
  cancelSteerState,
  canSteer,
  collectCapabilities,
  createForegroundSteerState,
  dispatchSteer,
  followForegroundMessage,
  handleCommandLifecycle,
  isBackgroundTasksDisabled,
  markSteersRead,
  promoteQuickReply,
  resetSteerState,
  settleTurnSteers,
  type ForegroundSteerState,
  type HeldQuickReply,
} from './quick-reply'
import { TerminalCommands } from './terminal-commands'
import { askedQuestions, toolView } from './tools'
import type {
  AccountInfo,
  AssistantMessage,
  ClaudeSdk,
  CommandLifecycleMessage,
  ContentBlock,
  ElicitationCompleteMessage,
  ElicitationRequest,
  ElicitationResult,
  FlagSettings,
  McpServerConfig,
  ModelInfo,
  ModelUsage,
  PermissionMode,
  PermissionResult,
  ModelRefusalFallbackMessage,
  PostModelSwitchHookInput,
  PreToolUseHookInput,
  PreToolUseHookOutput,
  PromptSuggestionMessage,
  Query,
  QueryOptions,
  ResolvedSettings,
  ResultMessage,
  SdkMessage,
  SettingSource,
  SlashCommandInfo,
  StoredMessage,
  StreamEvent,
  SystemMessage,
  ToolPermissionContext,
  UserInput,
  UserMessage,
} from './sdk'

/** Claude Code's tools that move a session into another worktree mid-session. */
export const WORKTREE_TOOLS = ['EnterWorktree', 'ExitWorktree'] as const

/** Regex matcher scoping `PreToolUse` to file-mutating built-in tools when workflow `allowed_paths` is active. */
const STEP_ALLOWED_PATH_TOOLS_MATCHER = '^(?:Write|Edit|MultiEdit|NotebookEdit)$'

export type LoadSdk = (entry: string) => Promise<ClaudeSdk>

const CONFIG_DIR = 'CLAUDE_CONFIG_DIR'
/** Serializes temporary process.env[CONFIG_DIR] mutations across all ClaudeConnection instances. */
let configDirEnvQueue: Promise<unknown> = Promise.resolve()
const CLI_VARIABLE = 'CLAUDE_CODE_EXECUTABLE'
const LIST_PAGE = 1000
const PENDING_SESSIONS = 32
const PENDING_DELIVERIES = 2000
const PENDING_TTL_MS = 60_000
const CLOSED_SESSIONS = 256
const PLUGIN_CHECKED_TOOLS_LIMIT = 256
/** Accepted pages that have not reported done; the oldest is forgotten past this. */
const OPEN_PAGES = 64
const TITLE_CONTEXT = 1000
const TITLE_MINIMUM = 10
/** How long a stop waits for Claude Code to exit before it goes on. */
const EXIT_WAIT_MS = 5_000
/** 后台任务在回合间隙自然结束后，等待 Claude Code 推送唤醒回合的交接保护窗口时长（毫秒）。 */
const WAKEUP_HANDOFF_MS = 1_500
/**
 * Maximum wait for `session_state_changed: idle` after a final `result` arrives before settling
 * the turn anyway, preventing a permanent stall if the CLI suppresses or omits `idle`.
 */
const POST_RESULT_IDLE_MS = 2_000
/**
 * Maximum wait after a pre-steer result followed by an intermediate `idle` (or non-state CLI)
 * for Claude Code to start the steered segment before falling back to settlement.
 */
const STEER_IDLE_GRACE_MS = 5_000
/** The most of a task's output the board reads, which is the tail Claude Code itself answers. */
const TASK_OUTPUT_LIMIT = 8 * 1024
const AUTH_STATUS_MS = 10_000
/** How long a context read waits for a query it just opened to connect its MCP servers. */
const MCP_CONNECT_MS = 10_000
const MCP_POLL_MS = 100
const INVALID_PARAMS = -32602
const USER_SOURCES: SettingSource[] = ['user', 'project', 'local']
/** Minimal system prompt for hidden lightweight utility sessions (`titles`, summaries, drafts). */
const TITLES_SYSTEM_PROMPT =
  'You are a concise assistant. Follow the prompt strictly and answer directly without tools.'

const CLAUDE_MODEL_ALIASES: ReadonlySet<string> = new Set([
  'default',
  'haiku',
  'sonnet',
  'opus',
  'fable',
  'best',
  'opusplan',
])

const RECOGNIZED_CLAUDE_MODEL_ID =
  /^(?:(?:[a-z0-9-]+\.)?anthropic\.)?claude-(?:\d+(?:[.-]\d+)?-)?(?:haiku|sonnet|opus|fable|instant)(?:[-@.\w:]*)$/i

const UNRECOGNIZED_MODEL_ERROR = /\bunrecognized_model\b|unrecognized model/i

/**
 * Whether `raw` names a standard Anthropic/Bedrock/Vertex Claude model or alias that Claude Code's
 * internal `generate_session_title` recognizes without logging `unrecognized_model`.
 */
export function isRecognizedClaudeModel(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('/')) return false
  const base = trimmed
    .replace(/\[[^\]]*\]$/, '')
    .trim()
    .toLowerCase()
  if (!base) return false
  return CLAUDE_MODEL_ALIASES.has(base) || RECOGNIZED_CLAUDE_MODEL_ID.test(base)
}

export interface SessionTitleConfig {
  customGateway: boolean
  smallFastModel: string | null
  defaultHaikuModel: string | null
  configuredModel: string | null
}

/**
 * Whether Claude Code's `generate_session_title` control request can run safely for this session
 * without hitting `[claude-code:unrecognized_model]` on custom gateways or non-Anthropic model ids.
 */
export function canUseClaudeGenerateSessionTitle(params: {
  customGateway: boolean
  smallFastModel: string | null
  defaultHaikuModel: string | null
  configuredModel: string | null
  choiceModel: string
  observedModel: string | null
  listedModels: readonly ModelInfo[]
  nativeTitleFailed?: boolean
}): boolean {
  if (params.nativeTitleFailed) return false
  if (params.smallFastModel !== null && !isRecognizedClaudeModel(params.smallFastModel)) {
    return false
  }
  if (params.defaultHaikuModel !== null && !isRecognizedClaudeModel(params.defaultHaikuModel)) {
    return false
  }
  if (!params.customGateway) return true
  if (params.choiceModel && params.choiceModel !== DEFAULT_MODEL) {
    if (!isRecognizedClaudeModel(params.choiceModel)) return false
    const listed = modelInfo(params.listedModels, params.choiceModel)
    if (listed?.resolvedModel && !isRecognizedClaudeModel(listed.resolvedModel)) return false
    return true
  }
  const defaultResolved =
    params.listedModels.find((model) => model.value === DEFAULT_MODEL)?.resolvedModel ?? null
  for (const candidate of [params.observedModel, defaultResolved, params.configuredModel]) {
    if (candidate && !isRecognizedClaudeModel(candidate)) return false
  }
  return true
}

export interface TurnAssistantReply {
  messageId: string
  /** Non-empty text blocks observed across `assistant` frames for this message. */
  blocks: string[]
  /** Non-empty text blocks from the most recent `assistant` frame for this message. */
  lastFrameBlocks: string[]
  /** Text blocks accumulated from `stream_event` `text_delta` chunks for this message. */
  streamedBlocks: string[]
  /** Whether this message included a client tool call (`tool_use` / `mcp_tool_use`). */
  hasToolUse: boolean
}

const NORMAL_RESULT_STOP_REASONS: ReadonlySet<string> = new Set(['end_turn', 'stop_sequence'])

function normalizeReplyText(text: string): string {
  return text.replace(/\r\n?/g, '\n').trim()
}

function replyMatchesResultText(reply: TurnAssistantReply, resultText: string): boolean {
  const target = normalizeReplyText(resultText)
  if (!target) return false
  const candidates = new Set<string>()
  const add = (value: string): void => {
    const normalized = normalizeReplyText(value)
    if (normalized) candidates.add(normalized)
  }
  for (const rawList of [reply.blocks, reply.lastFrameBlocks, reply.streamedBlocks]) {
    const list = rawList.filter((item) => item !== '')
    if (list.length === 0) continue
    add(list.join(''))
    add(list.join('\n'))
    add(list.join('\n\n'))
    add(list[list.length - 1]!)
  }
  return candidates.has(target)
}

/**
 * Detects a false-positive `result.is_error` on a normally completed Claude Code turn where
 * `result.result` repeats the already-completed non-synthetic assistant reply instead of
 * carrying a genuine error. Only pass `skipped` for denials verified by takeUncheckedRetry.
 */
export function isFalseErrorClaudeResult(
  result: ResultMessage,
  lastReply: TurnAssistantReply | null,
  failure: string | null,
  skipped: string | null = null,
): boolean {
  if (!result.is_error || result.subtype !== 'success') return false
  if (failure !== null || !lastReply || lastReply.hasToolUse) return false
  if (
    !skipped &&
    Array.isArray(result.errors) &&
    result.errors.some((item) => typeof item === 'string' && item.trim() !== '')
  ) {
    return false
  }
  const apiErrorStatus = (result as { api_error_status?: unknown }).api_error_status
  if (
    (typeof apiErrorStatus === 'number' && apiErrorStatus >= 400) ||
    (typeof apiErrorStatus === 'string' && apiErrorStatus.trim() !== '')
  ) {
    return false
  }
  if (result.terminal_reason != null && result.terminal_reason !== 'completed') return false
  if (result.stop_reason != null && !NORMAL_RESULT_STOP_REASONS.has(result.stop_reason)) {
    return false
  }
  if (typeof result.result !== 'string' || !result.result.trim()) return false
  return replyMatchesResultText(lastReply, result.result)
}

class Input implements AsyncIterable<UserInput> {
  private readonly items: UserInput[] = []
  private waiting: ((result: IteratorResult<UserInput>) => void) | null = null
  private done = false

  push(item: UserInput): void {
    if (this.done) return
    if (this.waiting) {
      const resolve = this.waiting
      this.waiting = null
      resolve({ value: item, done: false })
    } else {
      this.items.push(item)
    }
  }

  close(): void {
    this.done = true
    const resolve = this.waiting
    this.waiting = null
    resolve?.({ value: undefined, done: true })
  }

  [Symbol.asyncIterator](): AsyncIterator<UserInput> {
    return {
      next: () => {
        const item = this.items.shift()
        if (item) return Promise.resolve({ value: item, done: false })
        if (this.done) return Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve) => (this.waiting = resolve))
      },
      return: () => {
        this.close()
        return Promise.resolve({ value: undefined, done: true })
      },
    }
  }
}

interface Turn extends RetryState {
  resolve(result: PromptResult): void
  reject(error: unknown): void
  /** Claude Code said it runs the turn: an `idle` before that is from before it. */
  running: boolean
  cancelled: boolean
  tokens: TokenTotals | null
  models: Map<string, TokenTotals>
  stopReason: PromptResult['stopReason']
  error: AgentRequestError | null
  /** The text of a message Claude Code wrote itself, such as an error. */
  notice: string | null
  /** The kind of error such a message names, such as `authentication_failed`. */
  failure: string | null
  /** Latest non-synthetic, non-error top-level assistant reply observed in this turn. */
  lastReply: TurnAssistantReply | null
  /** The agent messages' text, for `collect`. */
  texts: string[] | null
  /** The agent's text as it streams, for `answer`. */
  onText: ((text: string) => void) | null
  /** Reports incremental output or reasoning activity during `collect`. */
  onActivity: (() => void) | null
  /** Claude Code started it between Kettu's turns, so its end goes to the host as an effect. */
  byAgent: boolean
  /** Steered user message UUIDs injected into this turn and not yet finished by a non-aborted result. */
  pendingSteers: Set<string>
  /**
   * True after a pre-steer abort or a completed result whose `user_message_uuid(s)` excluded a
   * pending steer: prevents an intermediate `idle` or `!session.busy` from ending the turn early.
   */
  awaitingSteer: boolean
  /**
   * True once a final `result` for this turn has arrived and only `session_state_changed: idle`
   * (or the post-result idle ceiling) remains before settlement.
   */
  resultSettling: boolean
  /** Ceiling timer settling `resultSettling` when `session_state_changed: idle` never arrives. */
  resultIdleTimer: ReturnType<typeof setTimeout> | null
  /** Grace timer settling `awaitingSteer` after an intermediate `idle` if no steered turn starts. */
  steerIdleTimer: ReturnType<typeof setTimeout> | null
}

interface Session {
  id: string
  cwd: string
  options: SessionOptions
  query: Query | null
  input: Input | null
  mapper: ClaudeMapper
  models: ModelInfo[]
  modes: PermissionMode[]
  choices: SessionChoices
  /** The mode it opened in, Claude Code's own default for new sessions. */
  openMode: PermissionMode
  /** The last mode other than plan its choices took, which a plan's approval starts with. */
  buildMode: PermissionMode | null
  config: ConfigOption[]
  turn: Turn | null
  /** Its query took up a history, whose spend the first result's running totals hold. */
  resumed: boolean
  /** The latest running totals by model; undefined until the query's first result. */
  totals: Record<string, ModelUsage> | undefined
  /** The running totals the history it took up ended with; null while unknown. */
  inherited: Record<string, ModelUsage> | null
  /** What a result without a turn reported, which the next turn counts. */
  unclaimed: Map<string, TokenTotals>
  /** The auto-compact windows and explicit max-context settings of this session. */
  compact: CompactWindows
  /** Raw model context windows reported by `getContextUsage().rawMaxTokens`, keyed by model id. */
  rawWindows: Map<string, number>
  /** Tells its model provider apart from others that may serve a model of the same id. */
  provider: string
  ignoreSdkCost?: boolean
  /** Whether Claude Code sends its state changes, which end a turn. */
  states: boolean
  /** Claude Code has not gone idle since it last ran, as while background agents hold it. */
  busy: boolean
  /** The jobs its Stop hook last said will wake it later, such as cron and /loop wakeups. */
  jobs: number
  /** Those of them that repeat. */
  recurringJobs: number
  /** The latest main-thread model. */
  model: string | null
  /** The main thread's message uuids, by API message id, for a fork point. */
  uuids: Map<string, string>
  commands: SlashCommandInfo[]
  terminal: Set<string>
  skills: Set<string>
  /** Reopen before the next prompt: the last one failed to sign in, or the query ended. */
  stale: boolean
  /** The hooks the folder declares itself, which the query runs only when `hooksHeld` is false. */
  hooks: FolderHooks | null
  /** The query was started with every hook off, the folder's not being allowed. */
  hooksHeld: boolean
  /** What the title is generated from, until one is settled on. */
  titleText: string | null
  /** Bumps each time `titleText` grows, so a failed ask is not repeated for the same text. */
  titleRev: number
  /** The revision a generation already answered with nothing. */
  titleForRev: number | null
  /** A title request already running. */
  titling: Promise<void> | null
  /** Effective gateway and model env used to decide whether `generate_session_title` is safe. */
  titleConfig: SessionTitleConfig
  /** Set once `generateSessionTitle` failed on a custom gateway or with `unrecognized_model`. */
  nativeTitleFailed: boolean
  /** The value ultracode inherits from Claude Code's settings; null until resolved. */
  ultracodeDefault: boolean | null
  /** What a session at its default effort runs at, besides the model's own default. */
  inheritedEffort: InheritedEffort
  /** Tunable effort levels from a third-party provider model when launched via providerLaunch. */
  customEffortLevels?: readonly string[]
  /** Set for a session opened only to read from. */
  quiet: boolean
  /** Its Claude Code process, while it runs. */
  process: ChildProcess | null
  /** The CLI that process was started from, and its version, when it says. */
  cli?: string
  version: string | undefined
  /** 回合间隙后台任务自然结束后等待自动唤醒的交接保护定时器。 */
  wakeupHandoff: ReturnType<typeof setTimeout> | null
  /** 交接保护窗口内暂缓投递的 `backgroundRunning: false` 状态。 */
  deferredIdleBackground: { listed: boolean } | null
  /** 由用户或宿主显式调用 `stopTask` 停止的任务 ID，结束时无需等待唤醒交接窗口。 */
  stoppedTasks: Set<string>
  /** Auto-allowed MCP tool names (`mcp__<server>__<tool>`) for this session. */
  autoAllowedTools: ReadonlySet<string>
  /** Kettu built-in tools auto-allowed for this session (also honored behind `call_kettu_tool`). */
  kettuAutoAllow: ReadonlySet<string>
  /** Tool use IDs already cleared by permission plugins in `PreToolUse` to avoid double checks. */
  pluginCheckedTools: Set<string>
  /** Tool use IDs already manually approved for workflow `allowed_paths` in `PreToolUse`. */
  stepApprovedTools: Set<string>
  /** Whether this process was opened with native `promptSuggestions: true`. */
  suggestionsEnabled: boolean
  /** Last pause state sent via `set_prompt_suggestions_paused` (a new CLI process starts unpaused). */
  suggestionsPaused: boolean
  /** Runtime capability flags advertised by this CLI process (`initializationResult().capabilities`). */
  capabilities: Set<string>
  /** Unread quick-reply steers by message uuid, kept so the user can escalate one to `priority: 'now'`. */
  quickReplies: Map<string, HeldQuickReply>
  /** Active top-level foreground tool calls and steers waiting to background them. */
  foregroundSteer: ForegroundSteerState
}

interface PendingPrompt {
  cancelled: boolean
  cancel(): void
  reject(error: Error): void
}

interface Pending {
  at: number
  items: Delivery[]
}

function setupOf(session: Session): SessionSetup {
  const modelLevels =
    session.models.length > 0
      ? buildModelLevels(session.models, session.inheritedEffort)
      : undefined
  const modelSpeeds = session.models.length > 0 ? buildModelSpeeds(session.models) : undefined
  return {
    config: session.config,
    ...(session.version !== undefined ? { harnessVersion: session.version } : {}),
    ...(modelLevels ? { modelLevels } : {}),
    ...(modelSpeeds ? { modelSpeeds } : {}),
  }
}

function newTurn(
  resolve: (result: PromptResult) => void,
  reject: (error: unknown) => void,
  texts: string[] | null,
): Turn {
  return {
    resolve,
    reject,
    running: false,
    cancelled: false,
    tokens: null,
    models: new Map(),
    stopReason: 'end_turn',
    error: null,
    notice: null,
    failure: null,
    lastReply: null,
    texts,
    onText: null,
    onActivity: null,
    byAgent: false,
    pendingSteers: new Set(),
    awaitingSteer: false,
    resultSettling: false,
    resultIdleTimer: null,
    steerIdleTimer: null,
  }
}

/** Extracts client user-message UUIDs that a Claude Code `result` frame reports consuming. */
function resultMessageUuids(result: ResultMessage): string[] {
  const uuids: string[] = []
  if (Array.isArray(result.user_message_uuids)) {
    for (const id of result.user_message_uuids) {
      if (typeof id === 'string' && id.length > 0 && !uuids.includes(id)) uuids.push(id)
    }
  }
  if (
    typeof result.user_message_uuid === 'string' &&
    result.user_message_uuid.length > 0 &&
    !uuids.includes(result.user_message_uuid)
  ) {
    uuids.push(result.user_message_uuid)
  }
  return uuids
}

function tokenTotals(usage: {
  input_tokens?: number | null
  output_tokens?: number | null
  cache_read_input_tokens?: number | null
  cache_creation_input_tokens?: number | null
}): TokenTotals {
  const input = usage.input_tokens ?? 0
  const output = usage.output_tokens ?? 0
  const cacheRead = usage.cache_read_input_tokens ?? 0
  const cacheWrite = usage.cache_creation_input_tokens ?? 0
  return {
    total: input + output + cacheRead + cacheWrite,
    input,
    output,
    thought: null,
    cacheRead,
    cacheWrite,
  }
}

function modelTotals(usage: ModelUsage): TokenTotals {
  return tokenTotals({
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    cache_read_input_tokens: usage.cacheReadInputTokens,
    cache_creation_input_tokens: usage.cacheCreationInputTokens,
  })
}

/** What each model spent between two readings of the running totals. */
function spentSince(
  now: Record<string, ModelUsage>,
  before: Record<string, ModelUsage>,
): Map<string, TokenTotals> {
  const spent = new Map<string, TokenTotals>()
  for (const [model, usage] of Object.entries(now)) {
    const was = before[model]
    const delta = modelTotals(usage)
    if (was) {
      const old = modelTotals(was)
      delta.input -= old.input
      delta.output -= old.output
      delta.cacheRead = (delta.cacheRead ?? 0) - (old.cacheRead ?? 0)
      delta.cacheWrite = (delta.cacheWrite ?? 0) - (old.cacheWrite ?? 0)
      delta.total -= old.total
    }
    if (delta.total > 0) spent.set(model, delta)
  }
  return spent
}

/**
 * What the first result after a resume adds. Its running totals go on from the history's, so what
 * those ended with is taken off, sub-agents and permission checks included. Where the history's
 * are unknown or do not fit, only the main thread's own usage is sure.
 */
function spentSinceResume(
  totals: Record<string, ModelUsage>,
  inherited: Record<string, ModelUsage> | null,
  usage: ResultMessage['usage'] | undefined,
  model: string | null,
): Map<string, TokenTotals> {
  const own = tokenTotals(usage ?? {})
  if (inherited) {
    const spent = spentSince(totals, inherited)
    const follows = Object.entries(inherited).every(
      ([name, was]) => totals[name] && modelTotals(totals[name]).total >= modelTotals(was).total,
    )
    const total = [...spent.values()].reduce((sum, tokens) => sum + tokens.total, 0)
    if (follows && total >= own.total) return spent
  }
  return new Map([[model ?? 'claude', own]])
}

/** Servers as the SDK's `mcpServers` record, by name. */
function claudeServers(servers: readonly McpServer[]): Record<string, McpServerConfig> {
  return Object.fromEntries(
    servers.map((server): [string, McpServerConfig] => [
      server.name,
      server.type === 'stdio'
        ? {
            type: 'stdio',
            command: server.command,
            args: [...server.args],
            env: Object.fromEntries(server.env.map((v) => [v.name, v.value])),
          }
        : {
            type: server.type,
            url: server.url,
            headers: Object.fromEntries(server.headers.map((h) => [h.name, h.value])),
          },
    ]),
  )
}

function toolInputRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** A resume of a session Claude Code has no history for. */
function missingSession(error: unknown): boolean {
  const text = errorText(error)
  return (
    text.includes('No conversation found with session ID') ||
    text === 'Query closed before response received'
  )
}

const SKILL_FILE = 'SKILL.md'
const SKILL_FRONTMATTER_BYTES = 16 * 1024

async function readSkillHead(file: string): Promise<string | null> {
  let handle
  try {
    handle = await open(file, 'r')
    if (!(await handle.stat()).isFile()) return null
    const buffer = Buffer.alloc(SKILL_FRONTMATTER_BYTES)
    const { bytesRead } = await handle.read(buffer, 0, SKILL_FRONTMATTER_BYTES, 0)
    return buffer.subarray(0, bytesRead).toString('utf8')
  } catch {
    return null
  } finally {
    await handle?.close()
  }
}

async function readSkillNamesFromDir(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  const names: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    if (entry.name.startsWith('.')) continue
    const text = await readSkillHead(path.join(dir, entry.name, SKILL_FILE))
    if (text === null) continue
    const fields = frontmatter(text)
    const name = (fields.name ?? entry.name).trim() || entry.name
    names.push(name)
  }
  return names
}

/**
 * Discovers Claude Code skill names on disk (project, user config, shared `.agents/skills`, and
 * local plugins such as Kettu's skill plugin) so slash commands can be tagged with `kind: 'skill'`
 * immediately on session open, before the first turn's `system.init` message arrives.
 */
export async function scanClaudeSkillsOnDisk(
  cwd: string,
  home: string,
  configDir: string,
  localPlugins: readonly string[] = [],
): Promise<Set<string>> {
  const dirs = [
    path.join(cwd, '.claude', 'skills'),
    path.join(configDir, 'skills'),
    path.join(cwd, '.agents', 'skills'),
    path.join(home, '.agents', 'skills'),
  ]
  const found = new Set<string>()
  const lists = await Promise.all(dirs.map(readSkillNamesFromDir))
  for (const list of lists) {
    for (const name of list) found.add(name)
  }
  await Promise.all(
    localPlugins.map(async (pluginDir) => {
      let pluginName: string | null = null
      try {
        const raw = await readFile(path.join(pluginDir, '.claude-plugin', 'plugin.json'), 'utf8')
        const manifest = JSON.parse(raw) as { name?: unknown }
        if (typeof manifest.name === 'string' && manifest.name.trim()) {
          pluginName = manifest.name.trim()
        }
      } catch {
        // A plugin without a readable manifest still contributes its bare skill names.
      }
      const names = await readSkillNamesFromDir(path.join(pluginDir, 'skills'))
      for (const name of names) {
        found.add(name)
        if (pluginName) found.add(`${pluginName}:${name}`)
      }
    }),
  )
  return found
}

/** Kettu's prompt as the content of Claude Code's user message. */
export function promptContent(blocks: readonly PromptBlock[]): ContentBlock[] {
  const content: ContentBlock[] = []
  for (const block of blocks) {
    switch (block.type) {
      case 'text':
        content.push({ type: 'text', text: block.text })
        break
      case 'image':
        content.push({
          type: 'image',
          source: { type: 'base64', media_type: block.mimeType, data: block.data },
        })
        break
      case 'resource_link':
        content.push({ type: 'text', text: `[@${block.name}](${block.uri})` })
        break
      case 'audio':
        if (block.uri) {
          const name =
            decodeURIComponent(block.uri.slice(block.uri.lastIndexOf('/') + 1)) || block.uri
          content.push({ type: 'text', text: `[@${name}](${block.uri})` })
        }
        break
      case 'resource': {
        const { uri } = block.resource
        const name = decodeURIComponent(uri.slice(uri.lastIndexOf('/') + 1)) || uri
        content.push({ type: 'text', text: `[@${name}](${uri})` })
        if ('text' in block.resource) {
          content.push({
            type: 'text',
            text: `\n<context ref="${uri}">\n${block.resource.text}\n</context>`,
          })
        }
        break
      }
    }
  }
  return content
}

/** Builds Claude Code's terminal sign-in methods for local or remote/SSH environments. */
export function claudeAuthMethods(
  env: Env,
  command?: string | null,
  platform: Platform = process.platform === 'win32'
    ? 'win32'
    : process.platform === 'linux'
      ? 'linux'
      : 'darwin',
): AuthMethodInfo[] {
  const remote = Boolean(
    getEnv(env, 'NO_BROWSER', platform) ||
    getEnv(env, 'SSH_CONNECTION', platform) ||
    getEnv(env, 'SSH_CLIENT', platform) ||
    getEnv(env, 'SSH_TTY', platform),
  )
  const cli = command?.trim() || 'claude'
  const terminal = (
    id: string,
    name: string,
    description: string,
    args: string[],
  ): AuthMethodInfo => ({
    id,
    name,
    description,
    type: 'terminal',
    command: cli,
    args,
    env: {},
  })
  return remote
    ? [terminal('claude-login', t('claude.auth.login'), t('claude.auth.loginDescription'), [])]
    : [
        terminal(
          'claude-ai-login',
          t('claude.auth.subscription'),
          t('claude.auth.subscriptionDescription'),
          ['auth', 'login', '--claudeai'],
        ),
        terminal('console-login', t('claude.auth.console'), t('claude.auth.consoleDescription'), [
          'auth',
          'login',
          '--console',
        ]),
      ]
}

/** The SDK's own copy of Claude Code, from its optional platform package. */
export function bundledCli(entry: string, platform = process.platform): string | null {
  const scope = '@anthropic-ai/claude-agent-sdk'
  const { arch } = process
  const musl =
    platform === 'linux' &&
    !(process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)
      ?.header?.glibcVersionRuntime
  const names =
    platform === 'linux'
      ? musl
        ? [`${scope}-linux-${arch}-musl`, `${scope}-linux-${arch}`]
        : [`${scope}-linux-${arch}`, `${scope}-linux-${arch}-musl`]
      : [`${scope}-${platform}-${arch}`]
  const binary = platform === 'win32' ? 'claude.exe' : 'claude'
  const require = createRequire(entry)
  for (const name of names) {
    try {
      const file = path.join(path.dirname(require.resolve(`${name}/package.json`)), binary)
      if (existsSync(file)) return file
    } catch {
      // Not installed for this platform.
    }
  }
  return null
}

/** 判断顶层用户消息是否为 Claude Code 后台任务 / Monitor 回流触发的 `<task-notification>` 唤醒帧。 */
function isTaskNotificationUser(message: UserMessage): boolean {
  if (message.parent_tool_use_id || message.agent_id) return false
  const origin = (message as { origin?: { kind?: unknown } }).origin
  if (origin?.kind === 'task-notification') return true
  const { content } = message.message
  if (typeof content === 'string') return /^\s*<task-notification>/.test(content)
  if (Array.isArray(content)) {
    return content.some(
      (block) =>
        block.type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string' &&
        /^\s*<task-notification>/.test((block as { text: string }).text),
    )
  }
  return false
}

/** First Claude Code CLI version that supports `set_prompt_suggestions_paused`. */
export const CLAUDE_PROMPT_SUGGESTIONS_MIN_VERSION = '2.1.280'

export interface ClaudeConnectionOptions {
  /** 覆盖后台任务结束后的唤醒交接保护窗口时长（毫秒），供测试注入。 */
  wakeupHandoffMs?: number
  /** Override the post-result wait ceiling for `session_state_changed: idle` (ms), for tests. */
  postResultIdleMs?: number
  /** Override the intermediate-`idle` grace window while awaiting a steered segment (ms), for tests. */
  steerIdleGraceMs?: number
  /** Override streaming JSONL transcript reader chunk/line limits, for tests. */
  transcriptOptions?: ReadTranscriptOptions
}

export class ClaudeConnection implements AgentConnection {
  readonly closed: Promise<void>
  private resolveClosed!: () => void
  private done = false
  private sdk: ClaudeSdk | null = null
  private cli: string | null = null
  /** Detected or observed Claude Code CLI version used for capability gating. */
  private cliVersion: string | null = null
  private readonly sessions = new Map<string, Session>()
  private readonly limitsSessions = new LimitsSessionTracker()
  /**
   * The window each model's latest unclamped result reported, by provider and lowercase id, for the
   * sessions without a result yet whose context report is clamped to the auto-compact window.
   */
  private readonly modelWindows = new Map<string, number>()
  private readonly targets = new Map<string, SessionTarget>()
  private readonly gate = new ReplayGate(() => {})
  private readonly pending = new Map<string, Pending>()
  /** Prompts awaiting `ready()` by session id so `cancel()` aborts dispatch even across reopens. */
  private readonly pendingPrompts = new Map<string, PendingPrompt>()
  /** Shared in-flight `ready()` handles so retries after pre-dispatch cancel avoid duplicate reopens. */
  private readonly readying = new Map<string, { active: boolean; promise: Promise<Session> }>()
  private readonly unregistered = new Set<string>()
  /** The session each subagent's task runs under. */
  private readonly children = new Map<string, string>()
  /** How many permissions each subagent has open. */
  private readonly asking = new Map<string, number>()
  /** The entry of each accepted `url` request, by elicitation id, until its server reports done. */
  private readonly openPages = new Map<string, { targetId: string; entryId: string }>()
  private account: string | null = null
  private readonly terminalCommands: TerminalCommands
  private readonly wakeupHandoffMs: number
  private readonly postResultIdleMs: number
  private readonly steerIdleGraceMs: number
  private readonly transcriptOptions?: ReadTranscriptOptions

  constructor(
    private readonly context: HostedContext,
    private readonly load: LoadSdk,
    options?: ClaudeConnectionOptions,
  ) {
    this.closed = new Promise((resolve) => (this.resolveClosed = resolve))
    this.cliVersion = context.cliVersion ?? null
    this.terminalCommands = new TerminalCommands(context.kettuDir, (level, message) =>
      context.hooks.log(level, message),
    )
    this.wakeupHandoffMs = options?.wakeupHandoffMs ?? WAKEUP_HANDOFF_MS
    this.postResultIdleMs = options?.postResultIdleMs ?? POST_RESULT_IDLE_MS
    this.steerIdleGraceMs = options?.steerIdleGraceMs ?? STEER_IDLE_GRACE_MS
    this.transcriptOptions = options?.transcriptOptions
  }

  get isClosed(): boolean {
    return this.done
  }

  get ownInstructions(): boolean {
    return true
  }

  get reportsBack(): boolean {
    return true
  }

  get hiddenSessions(): boolean {
    return true
  }

  get unpromptedSessions(): boolean {
    return this.hiddenSessions
  }

  ownTitlesFor(sessionId: string): OwnTitles | null | undefined {
    const session = this.sessions.get(sessionId)
    if (!session) return undefined
    return this.canGenerateSessionTitle(session) ? 'sent' : null
  }

  offersFullAccess(): boolean {
    return allowsBypassPermissions(this.env)
  }

  close(): void {
    if (this.done) return
    this.done = true
    for (const entry of this.readying.values()) entry.active = false
    this.readying.clear()
    for (const pending of this.pendingPrompts.values()) {
      pending.reject(this.closedError())
    }
    this.pendingPrompts.clear()
    for (const session of this.sessions.values()) {
      const turn = session.turn
      session.turn = null
      if (turn) {
        clearTurnTimers(turn)
        turn.reject(this.closedError())
      }
      void this.stop(session)
    }
    this.sessions.clear()
    void this.terminalCommands.flush()
    this.resolveClosed()
  }

  private closedError(): AgentRequestError {
    return new AgentRequestError('closed', 'The connection to Claude Code is closed')
  }

  /** The agent's environment with its own variables, as Claude Code gets it. */
  private get env(): Env {
    const merged: Env = { ...this.context.env, ...this.context.spec.env }
    const platform: Platform =
      this.context.platform ??
      (process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin')
    if (this.cli && getEnv(merged, CLI_VARIABLE, platform) !== undefined) {
      deleteEnv(merged, CLI_VARIABLE, platform)
      merged[CLI_VARIABLE] = this.cli
    }
    return merged
  }

  /** Where Claude Code keeps its Plan mode plans: `plans` in its configuration folder. */
  private plansFolder(): string {
    return path.join(this.configFolder(), 'plans')
  }

  private configFolder(): string {
    const env = this.env
    const home = env.HOME || env.USERPROFILE || os.homedir()
    return env[CONFIG_DIR] || path.join(home, '.claude')
  }

  /** A session's transcript as records, streamed line by line; a cut needs the turns a compaction folded. */
  private async transcript(sessionId: string, cwd: string, missingPoint = false) {
    const root = path.join(this.configFolder(), 'projects')
    const file = await findClaudeTranscript(root, cwd, sessionId)
    if (!file) {
      if (missingPoint) throw new RewindPointMissingError(t('rewind.noPoint'))
      throw new AgentRequestError('agent_error', t('agentRun.noSession', { id: sessionId }))
    }
    return await readTranscriptRecords(file, this.transcriptOptions)
  }

  async initialize(_appVersion: string, signal?: AbortSignal): Promise<AgentInit> {
    const entry = this.context.spec.command
    const loading = this.load(entry)
    const sdk = await (signal
      ? Promise.race([
          loading,
          new Promise<never>((_, reject) => {
            if (signal.aborted) reject(signal.reason)
            signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          }),
        ])
      : loading)
    this.sdk = sdk
    const platform: Platform =
      this.context.platform ??
      (process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin')
    this.cli =
      this.context.spec.cli?.trim() ||
      getEnv(this.env, CLI_VARIABLE, platform)?.trim() ||
      bundledCli(entry, platform)
    await this.terminalCommands.load()
    let version: string | null = null
    try {
      const manifest = JSON.parse(
        await readFile(path.join(path.dirname(entry), 'package.json'), 'utf8'),
      ) as { version?: unknown }
      version = typeof manifest.version === 'string' ? manifest.version : null
    } catch {
      // The version is only shown.
    }
    const env = this.env
    return {
      name: 'Claude Agent SDK',
      version,
      capabilities: {
        loadSession: true,
        listSessions: true,
        resumeSession: true,
        closeSession: true,
        deleteSession: true,
        forkSession: true,
        forkAtMessage: true,
        ownTitles: 'sent',
        logout: true,
        steering: true,
        quietSteering: true,
        stepSteering: true,
        quickReply: true,
        rewind: true,
        additionalDirectories: true,
        mcpHttp: true,
        mcpSse: true,
        mcpStdio: true,
        prompt: { image: true, audio: false, embeddedContext: true },
      },
      // A browser on another machine cannot finish the sign-in, so there Claude Code's own runs.
      authMethods: claudeAuthMethods(env, this.cli, platform),
      raw: { sdk: version, cli: this.cli },
    }
  }

  authenticate(methodId: string): Promise<void> {
    return Promise.reject(
      new AgentRequestError('agent_error', `${methodId} signs in in a terminal`, INVALID_PARAMS),
    )
  }

  async logout(): Promise<void> {
    const cli = await this.runnableCli()
    const child = this.context.spawn({
      command: cli,
      args: ['auth', 'logout'],
      env: this.env,
      signal: AbortSignal.timeout(AUTH_STATUS_MS),
    })
    let stderr = ''
    child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
    child.stdout?.resume()
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (exitCode) => resolve(exitCode))
    })
    if (code !== 0) {
      throw new AgentRequestError(
        'agent_error',
        stderr.trim() ||
          t('agent.program.exitedBare', { name: 'claude auth logout', code: String(code) }),
      )
    }
    this.account = null
  }

  private requireSdk(): ClaudeSdk {
    if (this.done) throw this.closedError()
    if (!this.sdk) throw new AgentRequestError('agent_error', t('claude.notStarted'))
    return this.sdk
  }

  private requireCli(): string {
    if (!this.cli) {
      throw new AgentRequestError('agent_error', t('claude.noProgram'))
    }
    return this.cli
  }

  /**
   * The CLI a new process starts from. The one found at `initialize` can go while the agent runs,
   * as when an npm install of Claude Code is replaced, so the host is asked each time.
   */
  private async runnableCli(): Promise<string> {
    const started = this.requireCli()
    const cli = this.context.currentCli ? await this.context.currentCli(started) : started
    if (cli !== this.cli) this.cliVersion = null // Another CLI, which may be older.
    this.cli = cli
    return cli
  }

  /**
   * Runs one of the SDK's own functions, which find the configuration folder in this process's
   * environment, with the agent's folder there; one at a time, since the environment is shared.
   */
  private withConfigDir<T>(work: () => Promise<T>): Promise<T> {
    const folder = this.env[CONFIG_DIR]
    const run = async (): Promise<T> => {
      const before = process.env[CONFIG_DIR]
      if (folder) process.env[CONFIG_DIR] = folder
      else delete process.env[CONFIG_DIR]
      try {
        return await work()
      } finally {
        if (before === undefined) delete process.env[CONFIG_DIR]
        else process.env[CONFIG_DIR] = before
      }
    }
    const next = configDirEnvQueue.then(run, run)
    configDirEnvQueue = next.catch(() => {})
    return next
  }

  // Sessions.

  async newSession(cwd: string, options: SessionOptions = {}): Promise<OpenedSession> {
    const sessionId = randomUUID()
    const session = await this.open(sessionId, cwd, options, { resume: false })
    return { sessionId, ...setupOf(session) }
  }

  async loadSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
  ): Promise<SessionSetup> {
    const sdk = this.requireSdk()
    const history = await this.withConfigDir(() => sdk.getSessionMessages(sessionId, { dir: cwd }))
    if (history.length === 0) {
      throw new AgentRequestError(
        'agent_error',
        t('agentRun.noSession', { id: sessionId }),
        RESOURCE_NOT_FOUND,
      )
    }
    const session = await this.open(sessionId, cwd, options, { resume: true })
    this.rememberUuids(session, history)
    const host = {
      sessionId,
      cwd,
      plans: this.plansFolder(),
      mapper: session.mapper,
      deliver: (delivery: Delivery) => this.deliver(delivery, true),
      child: (taskId: string) => void this.children.set(taskId, sessionId),
      subagentMessages: (taskId: string) =>
        this.withConfigDir(() => sdk.getSubagentMessages(sessionId, taskId, { dir: cwd })),
      log: this.context.hooks.log,
    }
    const pace = { signal: options.signal, check: () => void this.requireSdk() }
    await this.gate.run(sessionId, () => replayHistory(host, history, pace))
    return setupOf(session)
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
  ): Promise<SessionSetup> {
    const open = this.sessions.get(sessionId)
    const wantStepGuard = (options.stepAllowedPaths?.length ?? 0) > 0
    const hasStepGuard = (open?.options.stepAllowedPaths?.length ?? 0) > 0
    if (open?.query && !open.stale && wantStepGuard === hasStepGuard) {
      if (options.stepAllowedPaths !== undefined) {
        open.options = { ...open.options, stepAllowedPaths: [...options.stepAllowedPaths] }
      }
      return setupOf(open)
    }
    const session = await this.open(sessionId, cwd, options, { resume: true })
    return setupOf(session)
  }

  async forkSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
    point?: ForkPoint,
  ): Promise<OpenedSession> {
    const sdk = this.requireSdk()
    const upTo = point ? await this.forkUuid(sessionId, cwd, point) : undefined
    if (point && !upTo) {
      throw new AgentRequestError(
        'agent_error',
        t('agentRun.noForkPoint', { message: point.messageId, id: sessionId }),
        INVALID_PARAMS,
      )
    }
    if (options.hidden) {
      // A hidden fork writes no history: it reads the session's, up to the point, and keeps none.
      const forkId = randomUUID()
      const session = await this.open(forkId, cwd, options, {
        resume: true,
        from: sessionId,
        ...(upTo ? { at: upTo } : {}),
      })
      return { sessionId: forkId, config: session.config }
    }
    const forked = await this.withConfigDir(() =>
      sdk.forkSession(sessionId, { dir: cwd, ...(upTo ? { upToMessageId: upTo } : {}) }),
    )
    const session = await this.open(forked.sessionId, cwd, options, { resume: true })
    const refs = await this.transcript(forked.sessionId, cwd)
      .then(async (records) => {
        const source = await this.transcript(sessionId, cwd).catch(() => undefined)
        const mapped = forkedUuids(records, source)
        return Object.keys(mapped).length > 0 ? mapped : undefined
      })
      .catch(() => undefined)
    return { sessionId: forked.sessionId, ...(refs ? { refs } : {}), ...setupOf(session) }
  }

  /**
   * The uuid of the message a fork ends at: the API message id Kettu has, as this connection saw
   * it, in the full on-disk transcript (which preserves turns before automatic compactions), or
   * else in the SDK's history; falls back to text and occurrence for adapter-era threads.
   */
  private async forkUuid(sessionId: string, cwd: string, point: ForkPoint): Promise<string | null> {
    const live = this.sessions.get(sessionId)?.uuids.get(point.messageId)
    if (live) return live
    const records = await this.transcript(sessionId, cwd).catch(() => null)
    if (records && records.length > 0) {
      const hasMessageId = records.some(
        (record) =>
          record.type === 'assistant' &&
          (record.message as { id?: unknown } | undefined)?.id === point.messageId,
      )
      const resolvedRefs =
        !hasMessageId && forkedFromSessions(records).length > 0
          ? await this.resolveAncestorRefs(sessionId, cwd, records, point.messageId)
          : undefined
      const found = transcriptForkCut(records, point, resolvedRefs)
      if (found) return found
    }
    const sdk = this.requireSdk()
    const history = await this.withConfigDir(() => sdk.getSessionMessages(sessionId, { dir: cwd }))
    const groups = new Map<string, { uuid: string; text: string; uuids: Set<string> }>()
    for (const message of history) {
      if (message.type !== 'assistant' || message.parent_tool_use_id) continue
      const inner = message.message as AssistantMessage['message'] | undefined
      const id = inner?.id ?? message.uuid
      const group = groups.get(id) ?? {
        uuid: message.uuid,
        text: '',
        uuids: new Set<string>(),
      }
      group.uuid = message.uuid
      group.uuids.add(message.uuid)
      const content = inner?.content
      if (typeof content === 'string') {
        group.text += content
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === 'text') group.text += (block as { text: string }).text
        }
      }
      groups.set(id, group)
    }
    const exact = groups.get(point.messageId)
    if (exact) return exact.uuid
    for (const group of groups.values()) {
      if (group.uuids.has(point.messageId)) return group.uuid
    }
    const targetText = point.text.replace(/\r\n/g, '\n')
    const same = [...groups.values()].filter(
      (group) => group.text.replace(/\r\n/g, '\n') === targetText,
    )
    return same[point.occurrence - 1]?.uuid ?? null
  }

  private dropReadying(sessionId: string): void {
    const entry = this.readying.get(sessionId)
    if (entry) {
      entry.active = false
      this.readying.delete(sessionId)
    }
    const pending = this.pendingPrompts.get(sessionId)
    if (pending) {
      pending.reject(
        new AgentRequestError(
          'agent_error',
          t('agentRun.notOpen', { id: sessionId }),
          RESOURCE_NOT_FOUND,
        ),
      )
    }
  }

  async closeSession(sessionId: string, options?: { waitExit?: boolean }): Promise<void> {
    this.dropReadying(sessionId)
    const session = this.sessions.get(sessionId)
    if (!session) return
    this.sessions.delete(sessionId)
    await this.stop(session, options?.waitExit === true)
  }

  async deleteSession(sessionId: string): Promise<void> {
    this.dropReadying(sessionId)
    const session = this.sessions.get(sessionId)
    if (session) {
      this.sessions.delete(sessionId)
      // Claude Code writes the session's title and costs as it exits, which would list it again.
      await this.stop(session)
    }
    const sdk = this.requireSdk()
    await this.withConfigDir(() =>
      sdk.deleteSession(sessionId, session ? { dir: session.cwd } : {}),
    )
  }

  async listSessions(
    cwd: string | null,
    cursor: string | null,
  ): Promise<{ sessions: ListedSession[]; nextCursor: string | null }> {
    if (cwd === null) return { sessions: [], nextCursor: null }
    const sdk = this.requireSdk()
    const offset = Math.max(0, Number(cursor ?? 0) || 0)
    const infos = await this.withConfigDir(() =>
      sdk.listSessions({ dir: cwd, limit: LIST_PAGE, offset }),
    )
    return {
      sessions: infos.map((info) => ({
        sessionId: info.sessionId,
        title: info.customTitle ?? info.summary ?? null,
        updatedAt: Number.isFinite(info.lastModified)
          ? new Date(info.lastModified).toISOString()
          : null,
        cwd: info.cwd ?? cwd,
      })),
      nextCursor: infos.length === LIST_PAGE ? String(offset + LIST_PAGE) : null,
    }
  }

  /**
   * 当历史多级 fork 会话仍保留更早祖先会话的 prompt uuid 时，沿 `forkedFrom.sessionId` 向上回溯
   * 最多 4 层父 transcript 建立映射，避免仅凭单层 `forkedFrom` 漏匹配。
   */
  private async resolveAncestorRefs(
    sessionId: string,
    cwd: string,
    records: readonly TranscriptRecord[],
    targetRef: string,
  ): Promise<Record<string, string> | undefined> {
    if (hasDirectRef(records, targetRef)) return undefined
    const seen = new Set<string>([sessionId])
    let refs = forkedUuids(records)
    let frontier = forkedFromSessions(records)
    for (let depth = 0; depth < 4 && frontier.length > 0; depth++) {
      const nextFrontier: string[] = []
      for (const parentId of frontier) {
        if (seen.has(parentId)) continue
        seen.add(parentId)
        const parent = await this.transcript(parentId, cwd).catch(() => null)
        if (!parent) continue
        refs = chainForkedUuids(refs, parent)
        if (targetRef in refs) return refs
        for (const grandId of forkedFromSessions(parent)) {
          if (!seen.has(grandId)) nextFrontier.push(grandId)
        }
      }
      frontier = nextFrontier
    }
    return Object.keys(refs).length > 0 ? refs : undefined
  }

  /**
   * Cuts before the prompt `point` names with a fork that ends at the record before it, which the
   * fork copies with new uuids; the session itself is left as it is. Before the first prompt there
   * is nothing to copy, so the cut is an empty session the host starts.
   */
  async rewindSession(
    sessionId: string,
    cwd: string,
    point: RewindPoint,
    title: string | null,
  ): Promise<RewoundSession> {
    const sdk = this.requireSdk()
    let source: TranscriptRecord[]
    let upTo: string | null
    try {
      source = await this.transcript(sessionId, cwd, true)
      const resolvedRefs =
        point.ref !== null
          ? await this.resolveAncestorRefs(sessionId, cwd, source, point.ref)
          : undefined
      upTo = rewindCut(source, point, resolvedRefs)
    } catch (error) {
      if (!(error instanceof RewindPointMissing)) throw error
      throw new RewindPointMissingError(t('rewind.noPoint'))
    }
    if (upTo === null) return { sessionId: '' }
    const forked = await this.withConfigDir(() =>
      sdk.forkSession(sessionId, {
        dir: cwd,
        upToMessageId: upTo,
        ...(title ? { title } : {}),
      }),
    )
    const refs = forkedUuids(await this.transcript(forked.sessionId, cwd), source)
    return { sessionId: forked.sessionId, refs }
  }

  async copySession(sessionId: string, cwd: string): Promise<string> {
    const sdk = this.requireSdk()
    const forked = await this.withConfigDir(() => sdk.forkSession(sessionId, { dir: cwd }))
    return forked.sessionId
  }

  async removeHidden(sessionId: string): Promise<void> {
    await this.closeSession(sessionId)
    this.unregister(sessionId)
  }

  /**
   * Resolves the permission mode a new Claude Code session in `cwd` would open with from its
   * settings files without spawning a query process.
   */
  async defaultMode(cwd: string): Promise<PermissionMode> {
    const settings = await this.settings(cwd, USER_SOURCES)
    return defaultModeFromSettings(settings.values, allowsBypassPermissions(this.env))
  }

  // Opening a query.

  /**
   * Reads the settings a session starts with, the hooks, helpers and env the folder's own declare,
   * and what stands in for those helpers while they are held; an unreadable file only leaves the
   * defaults.
   */
  private async settings(
    cwd: string,
    sources: SettingSource[],
  ): Promise<{
    values: Record<string, unknown>
    known: boolean
    hooks: FolderHooks | null
    helpers: Record<string, string>
    sources: ResolvedSettings['sources'] | null
  }> {
    const sdk = this.requireSdk()
    try {
      const { values, hooks, helpers, read } = await this.withConfigDir(async () => {
        const resolved = await sdk.resolveSettings({ cwd, settingSources: sources })
        // A mode a repository's own settings escalate to holds only once Claude Code trusts it.
        return {
          values: sdk.filterEscalatingDefaultMode(resolved),
          hooks: folderHooks(resolved.sources),
          helpers: heldHelpers(resolved.sources),
          read: resolved.sources,
        }
      })
      return { values, known: true, hooks, helpers, sources: read }
    } catch (error) {
      this.context.hooks.log('warn', `Could not read Claude Code's settings: ${errorText(error)}`)
      return { values: {}, known: false, hooks: null, helpers: heldHelpers(null), sources: null }
    }
  }

  /** The flag settings in a file only the user can read, since inline they go on the command line. */
  private async writeFlags(flags: FlagSettings): Promise<string> {
    const dir = this.context.claudeSettingsDir
    if (!dir) throw new AgentRequestError('agent_error', "No folder for Claude Code's settings")
    return await writeFlagSettings(dir, flags)
  }

  /**
   * The session's MCP servers in a `--mcp-config` file only the user can read, so they override
   * Claude Code's own configuration at launch without putting tokens or keys on the command line.
   */
  private async writeMcpConfig(mcpServers: Record<string, McpServerConfig>): Promise<string> {
    const dir = this.context.claudeSettingsDir
    if (!dir) throw new AgentRequestError('agent_error', "No folder for Claude Code's settings")
    return await writeMcpConfig(dir, mcpServers)
  }

  private removeFlags(file: string): void {
    removeFlagSettings(file).catch((error: unknown) =>
      this.context.hooks.log(
        'warn',
        `Could not remove Claude Code's settings file: ${errorText(error)}`,
      ),
    )
  }

  private async open(
    sessionId: string,
    cwd: string,
    options: SessionOptions,
    how: { resume: boolean; from?: string; at?: string; quiet?: boolean },
  ): Promise<Session> {
    const sdk = this.requireSdk()
    const previous = this.sessions.get(sessionId)
    if (previous) void this.stop(previous)
    const hidden = options.hidden
    const bare = hidden === 'sample' || hidden === 'titles'
    const sources = hidden === 'titles' || hidden === 'limits' || bare ? [] : USER_SOURCES
    const settings = await this.settings(cwd, sources)
    const cliPlatform: Platform =
      this.context.platform ??
      (process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin')
    const allowBypass = allowsBypassPermissions(this.env)
    const modes = availableModes(allowBypass)
    const mode =
      options.fullAccess === true && allowBypass && !hidden
        ? 'bypassPermissions'
        : defaultModeFromSettings(settings.values, allowBypass)
    const input = new Input()
    const windowOf = (model: string, main: boolean): ResolvedContextWindow =>
      this.resolveWindow(session, model, main)
    const session: Session = {
      id: sessionId,
      cwd,
      options,
      query: null,
      input,
      mapper: new ClaudeMapper(sessionId, cwd, windowOf, this.plansFolder()),
      models: [],
      modes,
      choices: {
        mode,
        model: DEFAULT_MODEL,
        effort: DEFAULT_EFFORT,
        fast: false,
        ultracode: 'default',
      },
      openMode: mode,
      buildMode: null,
      config: [],
      turn: null,
      resumed: how.resume,
      totals: undefined,
      inherited: null,
      unclaimed: new Map(),
      compact: compactWindows(settings.known ? settings.values : {}, this.env, cliPlatform),
      rawWindows: new Map(),
      states: false,
      busy: false,
      jobs: 0,
      recurringJobs: 0,
      model: null,
      uuids: new Map(),
      commands: [],
      terminal: new Set(),
      skills: new Set(),
      stale: false,
      hooks: settings.hooks,
      hooksHeld: false,
      titleText: options.titled ? null : '',
      titleRev: 0,
      titleForRev: null,
      titling: null,
      provider: '',
      titleConfig: {
        customGateway: false,
        smallFastModel: null,
        defaultHaikuModel: null,
        configuredModel: null,
      },
      nativeTitleFailed: false,
      ultracodeDefault: settings.known ? settings.values.ultracode === true : null,
      inheritedEffort: { modelSettings: settings.values.modelSettings },
      customEffortLevels: options.providerLaunch?.effortLevels,
      quiet: how.quiet === true,
      process: null,
      version: undefined,
      wakeupHandoff: null,
      deferredIdleBackground: null,
      stoppedTasks: new Set(),
      autoAllowedTools: new Set(),
      kettuAutoAllow: new Set(),
      pluginCheckedTools: new Set(),
      stepApprovedTools: new Set(),
      suggestionsEnabled: false,
      suggestionsPaused: false,
      capabilities: new Set(),
      quickReplies: new Map(),
      foregroundSteer: createForegroundSteerState(),
    }
    // A fork that reads another session's history keeps no log of its own to go on from.
    const prior = how.resume && !how.from && this.inheritTotals(session, previous?.totals ?? null)
    const providerFlagEnv = options.providerLaunch?.claudeFlagEnv
      ? {
          ...buildForeignClaudeCompactWindowClear(settings.values, this.env, cliPlatform),
          ...options.providerLaunch.claudeFlagEnv,
        }
      : options.officialProviderIsolation
        ? buildOfficialClaudeIsolationEnv(settings.values, this.env, cliPlatform)
        : undefined
    const env: QueryOptions['env'] = {
      ...this.env,
      CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
      // Kettu's memory stands in for Claude Code's own, which would load and write beside it.
      ...(options.memory ? { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } : {}),
      ...(providerFlagEnv ?? {}),
    }
    const flags: Record<string, unknown> = {}
    // Default thinking summaries on for visible sessions so newer models still stream thinking
    // blocks unless the resolved settings already configure showThinkingSummaries.
    if (!hidden && settings.known && typeof settings.values.showThinkingSummaries !== 'boolean') {
      flags.showThinkingSummaries = true
    }
    // Through the SDK, Claude Code runs the hooks and the helper commands of a folder's own
    // settings without asking, the helpers as soon as it starts, and takes its env, which may send
    // requests and sign-ins elsewhere; a hidden session runs no hooks.
    const held = await this.hooksHeld(cwd, options, settings, !hidden)
    session.hooksHeld = !hidden && held
    if (hidden || held) flags.disableAllHooks = true
    if (held) {
      Object.assign(flags, settings.helpers)
      const withheld = heldEnv(settings.sources, env)
      if (Object.keys(withheld).length > 0) {
        flags.env = withheld
        // The window Kettu shows follows the env the session runs with.
        const values = settings.values.env
        const own = typeof values === 'object' && values !== null ? values : {}
        session.compact = compactWindows(
          { ...settings.values, env: { ...own, ...withheld } },
          this.env,
          cliPlatform,
        )
      }
    }
    // Forward user sign-in and model catalog settings to isolated hidden sessions before
    // `providerFlagEnv` so a selected Kettu model provider always overrides agent settings.json.
    let forwardedUserSettings: Record<string, unknown> | null = null
    if (bare || hidden === 'limits') {
      const forwarded = applyHiddenUserSettings(flags, (await this.settings(cwd, ['user'])).values)
      forwardedUserSettings = forwarded
      if (forwarded.modelSettings !== undefined) {
        session.inheritedEffort = {
          ...session.inheritedEffort,
          modelSettings: forwarded.modelSettings,
        }
      }
    }
    if (providerFlagEnv && Object.keys(providerFlagEnv).length > 0) {
      const existingFlagEnv =
        typeof flags.env === 'object' && flags.env !== null
          ? (flags.env as Record<string, unknown>)
          : {}
      flags.env = { ...existingFlagEnv, ...providerFlagEnv }
      // When launching a session with a Kettu-managed model provider, shadow any native
      // apiKeyHelper or top-level model pinned in ~/.claude/settings.json so external proxy
      // settings cannot leak credentials or override the selected provider model.
      if (options.providerLaunch?.claudeFlagEnv) {
        flags.apiKeyHelper = ''
        if (providerFlagEnv.ANTHROPIC_MODEL) {
          flags.model = providerFlagEnv.ANTHROPIC_MODEL
        }
      }
      const values = settings.values.env
      const own = typeof values === 'object' && values !== null ? values : {}
      session.compact = compactWindows(
        { ...settings.values, env: { ...own, ...existingFlagEnv, ...providerFlagEnv } },
        env as Env,
        cliPlatform,
      )
    }
    const home = this.env.HOME || this.env.USERPROFILE || os.homedir()
    const configDir = this.env[CONFIG_DIR] || path.join(home, '.claude')
    const strict = bare || options.leaveOwnOut === true
    if (strict && !bare) {
      const read = (from: SettingSource[]) => this.settings(cwd, from)
      const skillNames = readSkillNamesFromDir
      Object.assign(flags, await ownItemsOff({ cwd, home, configDir, read, skillNames }))
    } else if (!bare && options.skillsOff && options.skillsOff.length > 0) {
      Object.assign(flags, await linkedSkillsOff(cwd, options.skillsOff, readSkillNamesFromDir))
    }
    const baseSettingsEnv =
      typeof settings.values.env === 'object' &&
      settings.values.env !== null &&
      !Array.isArray(settings.values.env)
        ? (settings.values.env as Record<string, unknown>)
        : {}
    const flagEnv =
      typeof flags.env === 'object' && flags.env !== null && !Array.isArray(flags.env)
        ? (flags.env as Record<string, unknown>)
        : {}
    const effectiveTitleSettings: Record<string, unknown> = {
      ...settings.values,
      env: { ...baseSettingsEnv, ...flagEnv },
    }
    const envOf = (name: string): string | null =>
      effectiveClaudeEnv(env as Env, effectiveTitleSettings, name, cliPlatform)
    // Claude Code runs every request at this variable's level, whatever level the session picks, and
    // reads it again whenever its settings change. The session only starts at it.
    const pinnedEffort = envOf(EFFORT_ENV)?.toLowerCase()
    if (pinnedEffort || !hidden) flags.env = { ...flagEnv, [EFFORT_ENV]: '' }
    session.inheritedEffort = { ...session.inheritedEffort, env: pinnedEffort }
    const startEffort = startingEffort(pinnedEffort, session.customEffortLevels)
    session.provider = providerKey(envOf)
    session.foregroundSteer.disabled = isBackgroundTasksDisabled(
      env as Env,
      effectiveTitleSettings,
      cliPlatform,
    )
    session.titleConfig = {
      customGateway:
        Boolean(options.providerLaunch) ||
        hasCustomClaudeBaseUrl(env as Env, effectiveTitleSettings, cliPlatform),
      smallFastModel: effectiveClaudeEnv(
        env as Env,
        effectiveTitleSettings,
        'ANTHROPIC_SMALL_FAST_MODEL',
        cliPlatform,
      ),
      defaultHaikuModel: effectiveClaudeEnv(
        env as Env,
        effectiveTitleSettings,
        'ANTHROPIC_DEFAULT_HAIKU_MODEL',
        cliPlatform,
      ),
      configuredModel:
        (typeof flags.model === 'string' && flags.model.trim() ? flags.model.trim() : null) ??
        effectiveClaudeEnv(env as Env, effectiveTitleSettings, 'ANTHROPIC_MODEL', cliPlatform) ??
        (typeof settings.values.model === 'string' && settings.values.model.trim()
          ? settings.values.model.trim()
          : null),
    }
    const servers = bare ? [] : (options.mcpServers ?? [])
    const provided = new Set(servers.map((server) => server.name))
    // Additional copies in Claude Code's own config that share an endpoint under another name are
    // denied by name; never deny a name Kettu itself provides.
    const replaced = [
      ...new Set(
        servers.flatMap((server) => server.replaces ?? []).filter((name) => !provided.has(name)),
      ),
    ]
    // Through the SDK, Claude Code starts the servers of a folder's .mcp.json without asking, so
    // it starts none: Kettu runs those the user let start and hands them in `servers`.
    const declared = bare
      ? []
      : await declaredServers(cwd, (message) => this.context.hooks.log('warn', message))
    if (declared.length > 0) flags.disabledMcpjsonServers = declared.map((server) => server.name)
    if (replaced.length > 0) {
      flags.deniedMcpServers = replaced.map((serverName) => ({ serverName }))
    }
    // Passed via a user-only `--mcp-config` file instead of inline `mcpServers` or a post-init
    // `setMcpServers`: tokens stay off the command line and Kettu's copies shadow Claude Code's
    // own configuration before Claude Code spawns any duplicate servers.
    const mcpServers = claudeServers(servers)
    session.autoAllowedTools = new Set(
      servers.flatMap((server) =>
        server.type === 'stdio'
          ? []
          : (server.autoAllow ?? []).map((tool) => `mcp__${server.name}__${tool}`),
      ),
    )
    const kettuServer = servers.find(
      (server) => server.type !== 'stdio' && server.name === SERVICE_NAME,
    )
    session.kettuAutoAllow = new Set(
      kettuServer && kettuServer.type !== 'stdio' ? (kettuServer.autoAllow ?? []) : [],
    )
    const preToolUseMatcher = bare ? null : mcpPreToolUseMatcher(servers)
    const stepPathMatcher =
      !bare && (options.stepAllowedPaths?.length ?? 0) > 0 ? STEP_ALLOWED_PATH_TOOLS_MATCHER : null
    const preToolUseHooks: NonNullable<NonNullable<QueryOptions['hooks']>['PreToolUse']> = []
    if (preToolUseMatcher) {
      preToolUseHooks.push({
        matcher: preToolUseMatcher,
        hooks: [
          (hookInput, toolUseId, { signal }) =>
            this.preToolUse(session, hookInput, toolUseId, signal),
        ],
      })
    }
    if (stepPathMatcher) {
      preToolUseHooks.push({
        matcher: stepPathMatcher,
        hooks: [
          (hookInput, toolUseId, { signal }) =>
            this.preToolUseStepAllowedPaths(session, hookInput, toolUseId, signal),
        ],
      })
    }
    if (!bare) preToolUseHooks.push(writeOptionHook(() => session.choices.mode))
    // Every tool goes past the plugins that may stop one, whatever its permission says.
    if (!bare) {
      preToolUseHooks.push({
        hooks: [
          (hookInput, toolUseId, { signal }) =>
            this.showToPlugins(session, hookInput, toolUseId, signal),
        ],
      })
    }
    const plugins = bare
      ? []
      : (options.localPlugins ?? []).map((folder) => ({ type: 'local' as const, path: folder }))
    const prompts = options.promptAhead
      ? []
      : [
          ...servers.flatMap((server) => (server.type === 'stdio' ? [] : (server.prompt ?? []))),
          ...(options.memory ? [options.memory.text] : []),
          ...(options.role ? [options.role] : []),
          ...(options.workspace ? [options.workspace] : []),
          ...(options.botContext ? [options.botContext] : []),
        ]
    const cli = await this.runnableCli()
    session.cli = cli
    if (getEnv(env as Env, CLI_VARIABLE, cliPlatform) !== undefined) {
      deleteEnv(env as Env, CLI_VARIABLE, cliPlatform)
      env[CLI_VARIABLE] = cli
    }
    const effectiveEntrypointEnv: Record<string, unknown> = {}
    for (const layer of [baseSettingsEnv, flagEnv, providerFlagEnv]) {
      if (!layer) continue
      for (const [key, value] of Object.entries(layer)) {
        if (cliPlatform === 'win32') {
          const upper = key.toUpperCase()
          for (const existing of Object.keys(effectiveEntrypointEnv)) {
            if (existing.toUpperCase() === upper) delete effectiveEntrypointEnv[existing]
          }
        }
        effectiveEntrypointEnv[key] = value
      }
    }
    const effectiveSettings = { ...settings.values, env: effectiveEntrypointEnv }
    const url = effectiveClaudeEnv(env as Env, effectiveSettings, 'ANTHROPIC_BASE_URL', cliPlatform)
    session.ignoreSdkCost = ignoreSdkCostOnOpen(url, previous?.ignoreSdkCost)
    applyEntrypoint(env as Env, cliPlatform, {
      customEndpoint: usesCustomClaudeEndpoint(env as Env, effectiveSettings, cliPlatform),
    })
    // Kettu reads the models of its own providers itself, and a bare session shows no list.
    let gatewayModels: Promise<GatewayModelList | null> | undefined
    if (!options.providerLaunch && !bare) {
      listGatewayModels(env as Env, effectiveSettings, cliPlatform)
      gatewayModels = this.context.hooks.gatewayModels?.()
    }
    // Written last, so nothing that could still fail leaves them behind.
    const launchFiles: string[] = []
    let settingsFile: string | null = null
    let mcpConfigFile: string | null = null
    try {
      if (Object.keys(flags).length > 0) {
        settingsFile = await this.writeFlags(flags)
        launchFiles.push(settingsFile)
      }
      if (Object.keys(mcpServers).length > 0) {
        mcpConfigFile = await this.writeMcpConfig(mcpServers)
        launchFiles.push(mcpConfigFile)
      }
    } catch (error) {
      for (const file of launchFiles) this.removeFlags(file)
      throw error
    }
    let spawned = false
    const STDERR_TAIL_LIMIT = 4 * 1024
    let stderrTail = ''
    const stderrCleanup: (() => void)[] = []
    const cliVersion = cli === this.cli ? this.cliVersion : null
    // Gate native Claude Code promptSuggestions on CLI >= 2.1.280 so backgrounded sessions can
    // always be paused via `set_prompt_suggestions_paused`; older or unproven CLIs stay off.
    const promptSuggestions =
      options.suggestions === true &&
      !hidden &&
      versionAtLeast(cliVersion, CLAUDE_PROMPT_SUGGESTIONS_MIN_VERSION)
    session.suggestionsEnabled = promptSuggestions
    const queryOptions: QueryOptions = {
      cwd: options.resolveClaudeCwd ? await options.resolveClaudeCwd(cwd) : cwd,
      ...(!bare && options.additionalDirectories?.length
        ? { additionalDirectories: [...options.additionalDirectories] }
        : {}),
      env,
      pathToClaudeCodeExecutable: cli,
      spawnClaudeCodeProcess: (spawn) => {
        const child = this.context.spawn({
          command: spawn.command,
          args: spawn.args,
          ...(spawn.cwd ? { cwd: spawn.cwd } : {}),
          env: spawn.env as Env,
          signal: spawn.signal,
        })
        spawned = true
        session.process = child
        // Capture startup stderr because the SDK's ProcessTransport leaves stderrTail empty when
        // using a custom spawnClaudeCodeProcess callback.
        if (child.stderr) {
          const onStderr = (chunk: Buffer | string): void => {
            stderrTail += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
            if (stderrTail.length > STDERR_TAIL_LIMIT) {
              stderrTail = stderrTail.slice(-STDERR_TAIL_LIMIT)
            }
          }
          child.stderr.on('data', onStderr)
          stderrCleanup.push(() => child.stderr?.off('data', onStderr))
        }
        // Kept while the process runs, which hands the paths on to the processes it starts.
        if (launchFiles.length > 0) {
          let removed = false
          const remove = (): void => {
            if (removed) return
            removed = true
            for (const file of launchFiles) this.removeFlags(file)
          }
          child.once('exit', remove)
          // An error without a pid is a spawn that failed; with one, 'exit' still follows.
          child.once('error', () => {
            if (child.pid === undefined) remove()
          })
        }
        return child
      },
      includePartialMessages: true,
      // Claude Code before 2.1.89 does not start with the flag this sets.
      includeHookEvents: !hidden && versionAtLeast(cliVersion, '2.1.89'),
      forwardSubagentText: true,
      perTaskStopAffordance: true,
      ...(promptSuggestions ? { promptSuggestions: true } : {}),
      settingSources: sources,
      systemPrompt:
        hidden === 'titles'
          ? TITLES_SYSTEM_PROMPT
          : {
              type: 'preset',
              preset: 'claude_code',
              ...(prompts.length > 0 && !bare ? { append: prompts.join('\n\n') } : {}),
            },
      // Hidden utility sessions (`sample`, `titles`) get no tools or user MCP servers at all.
      tools: bare ? [] : { type: 'preset', preset: 'claude_code' },
      ...(strict ? { strictMcpConfig: true } : {}),
      // Do not pass bare mcp__* entries in allowedTools: the SDK emits
      // CLAUDE_SDK_CAN_USE_TOOL_SHADOWED and bypasses canUseTool and permission plugins.
      // Auto-allowed MCP tools are approved via PreToolUse (with canUseTool fallback).
      // Kettu keeps a session in its folder: the panels, the diffs and the permission scope follow
      // that folder, and a worktree is Kettu's to make.
      ...(bare ? {} : { disallowedTools: [...WORKTREE_TOOLS] }),
      permissionMode: mode,
      allowDangerouslySkipPermissions: allowBypass,
      canUseTool: (...call) => this.canUseTool(session, ...call),
      ...(hidden ? {} : { askWhenAutoModeCannotCheck: true }),
      onElicitation: (request, { signal, requestId }) =>
        this.elicit(session, request, requestId, signal),
      hooks: {
        ...(preToolUseHooks.length > 0 ? { PreToolUse: preToolUseHooks } : {}),
        ...(bare ? {} : { PostToolUse: [noteHook(() => session.turn)] }),
        PostModelSwitch: [
          {
            hooks: [
              async (switched) => {
                this.modelSwitched(session, switched)
                return {}
              },
            ],
          },
        ],
        Stop: [
          {
            hooks: [
              async (stopped) => {
                if (Array.isArray(stopped.session_crons)) {
                  const synced = session.mapper.scheduled.syncSessionCrons(stopped.session_crons)
                  if (synced.changed) {
                    for (const delivery of session.mapper.backgroundDelivery()) {
                      this.deliver(delivery)
                    }
                  }
                  this.scheduled(session, synced.jobs, synced.recurring, synced.changed)
                }
                return {}
              },
            ],
          },
        ],
      },
      ...(plugins.length > 0 ? { plugins } : {}),
      ...(startEffort ? { effort: startEffort } : {}),
      ...(settingsFile ? { settings: settingsFile } : {}),
      extraArgs: {
        'replay-user-messages': null,
        ...(mcpConfigFile ? { 'mcp-config': mcpConfigFile } : {}),
      },
      ...(hidden ? { persistSession: false } : {}),
      ...(how.from
        ? {
            resume: how.from,
            forkSession: true,
            sessionId,
            ...(how.at ? { resumeSessionAt: how.at } : {}),
          }
        : how.resume
          ? { resume: sessionId }
          : { sessionId }),
    }
    let query: Query
    try {
      query = sdk.query({ prompt: input, options: queryOptions })
    } catch (error) {
      if (!spawned) for (const file of launchFiles) this.removeFlags(file)
      throw error
    }
    session.query = query
    this.context.hooks.traffic('out', { method: 'query', sessionId, resume: how.resume })
    const reading = this.read(session, query, prior)
    const diskSkills = bare
      ? Promise.resolve(new Set<string>())
      : scanClaudeSkillsOnDisk(cwd, home, configDir, options.localPlugins).catch(
          () => new Set<string>(),
        )
    let init
    try {
      init = await query.initializationResult()
    } catch (error) {
      session.query = null
      input.close()
      query.close()
      if (!spawned) for (const file of launchFiles) this.removeFlags(file)
      void reading
      const detail = errorText(error)
      const stderr = stderrTail.trim()
      const message = stderr && !detail.includes(stderr) ? `${detail}\n${stderr}` : detail
      if (how.resume && (missingSession(error) || missingSession(stderr))) {
        throw new AgentRequestError('agent_error', message, RESOURCE_NOT_FOUND)
      }
      throw new AgentRequestError('agent_error', message)
    } finally {
      for (const off of stderrCleanup.splice(0)) off()
    }
    if (this.done) {
      query.close()
      throw this.closedError()
    }
    for (const name of await diskSkills) session.skills.add(name)
    // 单会话直连第三方模型服务商时不上报账号，严防覆盖智能体全局官方订阅状态与套餐限额。
    if (!options.providerLaunch) {
      // 优先使用生效配置识别第三方 API / 网关，避免 init.account 遗漏 tokenSource 或带入过期订阅字段。
      const accountSettings = forwardedUserSettings ?? (held ? {} : settings.values)
      this.reportAccount(init.account, accountSettings)
    }
    const gateway = (await gatewayModels) ?? null
    session.models = claudeModelsOn(
      namedAsLaunched(init.models ?? [], settings.values.modelPicker, providerFlagEnv ?? {}, envOf),
      // A folder's own settings may send its sessions elsewhere.
      gateway && claudeGoesTo(gateway.address, env as Env, effectiveSettings, cliPlatform)
        ? gateway
        : null,
      (name) => effectiveClaudeEnv(env as Env, effectiveSettings, name, cliPlatform),
    )
    const model =
      options.providerLaunch?.claudeFlagEnv?.ANTHROPIC_MODEL ??
      (typeof settings.values.model === 'string'
        ? settings.values.model
        : typeof flags.model === 'string'
          ? flags.model
          : (this.env.ANTHROPIC_MODEL ?? null))
    session.choices.model = settingsModel(session.models, model)
    if (typeof settings.values.effortLevel === 'string' && !startEffort) {
      session.choices.effort = settings.values.effortLevel
    }
    session.choices.fast = init.fast_mode_state !== undefined && init.fast_mode_state !== 'off'
    if (typeof init.claude_code_version === 'string') {
      session.version = init.claude_code_version
      if (cli === this.cli) this.cliVersion = init.claude_code_version
    }
    session.capabilities = collectCapabilities(init.capabilities)
    session.commands = init.commands ?? []
    session.terminal = new Set(this.terminalCommands.namesFor(session.version))
    session.config = buildConfig(
      session.models,
      session.choices,
      modes,
      session.ultracodeDefault,
      session.inheritedEffort,
      session.customEffortLevels,
    )
    this.sessions.set(sessionId, session)
    if (!session.quiet) {
      this.unregistered.delete(sessionId)
      this.publishCommands(session)
    }
    return session
  }

  private reportAccount(
    info: AccountInfo | undefined,
    settings: Record<string, unknown> = {},
  ): void {
    const account =
      configuredClaudeAccount(this.env, settings, process.platform) ?? mapAccount(info)
    if (account) this.report(account)
  }

  private report(account: AgentAccount): void {
    const key = JSON.stringify(account)
    if (key === this.account) return
    this.account = key
    this.context.hooks.account(account)
  }

  private publishCommands(session: Session): void {
    const commands = mapCommands(session.commands, session.terminal, session.skills)
    this.deliver({
      sessionId: session.id,
      map: () => ({ patches: [{ op: 'session.update', changes: { commands } }], effects: [] }),
    })
  }

  private rememberUuids(session: Session, history: readonly StoredMessage[]): void {
    for (const message of history) {
      if (message.type !== 'assistant' || message.parent_tool_use_id) continue
      if (typeof message.uuid !== 'string' || message.uuid === '') continue
      const rawId = (message.message as { id?: unknown } | undefined)?.id
      const id = typeof rawId === 'string' && rawId !== '' ? rawId : message.uuid
      session.uuids.set(id, message.uuid)
    }
  }

  /**
   * Stops a session's query; its turn ends as the query's end ends it. Settles once its Claude
   * Code has exited, which writes the session's last state to its history as it goes. One that
   * takes too long is no longer waited for or, with `waitExit`, killed.
   */
  private stop(session: Session, waitExit = false): Promise<void> {
    this.clearWakeupHandoff(session)
    if (session.turn) clearTurnTimers(session.turn)
    session.stoppedTasks.clear()
    session.pluginCheckedTools.clear()
    resetSteerState(session)
    const { query, input, process: child } = session
    session.query = null
    session.input = null
    session.process = null
    input?.close()
    query?.close()
    const hadScheduled = session.jobs > 0 || session.mapper.scheduled.count > 0
    for (const delivery of session.mapper.endAll('cancelled')) this.deliver(delivery)
    for (const delivery of session.mapper.endBackground()) this.deliver(delivery)
    this.scheduled(session, 0, 0, hadScheduled)
    for (const [task, root] of this.children) if (root === session.id) this.children.delete(task)
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (waitExit) child.kill('SIGKILL')
        else resolve()
      }, EXIT_WAIT_MS)
      child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  private async read(session: Session, query: Query, prior: Promise<void> | false): Promise<void> {
    let failure: unknown = null
    try {
      for await (const message of query) {
        if (session.query !== query) break
        this.context.hooks.traffic('in', message)
        const replayed = this.gate.released(session.id)
        if (replayed) await replayed
        if (message.type === 'result' && prior) prior = (await prior, false)
        if (session.query !== query) break
        this.handle(session, message)
      }
    } catch (error) {
      failure = error
    }
    this.ended(session, query, failure)
  }

  private requestError(session: Session, turn: Turn, text: string): AgentRequestError {
    return claudeRequestError(
      {
        failure: turn.failure,
        text,
        notice: turn.notice,
        gateway: session.titleConfig.customGateway,
        kettuProvider: Boolean(session.options.providerLaunch),
      },
      missingSession(text) ? RESOURCE_NOT_FOUND : undefined,
    )
  }

  /** The query ended: the session reopens on its next prompt, and a running turn fails. */
  private ended(session: Session, query: Query, failure: unknown): void {
    const current = session.query === query
    if (current) {
      this.clearWakeupHandoff(session)
      session.stoppedTasks.clear()
      session.pluginCheckedTools.clear()
      resetSteerState(session)
      session.query = null
      session.input?.close()
      session.input = null
      session.stale = true
      const hadScheduled = session.jobs > 0 || session.mapper.scheduled.count > 0
      for (const delivery of session.mapper.endAll('error')) this.deliver(delivery)
      for (const delivery of session.mapper.endBackground()) this.deliver(delivery)
      this.scheduled(session, 0, 0, hadScheduled)
    }
    const turn = session.turn
    if (current || !session.query) loseSteers(session)
    if (!turn || (!current && session.query)) return
    session.turn = null
    resetSteerState(session)
    clearTurnTimers(turn)
    if (this.done) turn.reject(this.closedError())
    else if (turn.cancelled) turn.resolve(this.turnResult(turn, 'cancelled'))
    else if (turn.error) turn.reject(turn.error)
    else if (turn.failure) {
      const text = turn.notice || turn.failure
      turn.reject(this.requestError(session, turn, text))
    } else {
      const message = failure ? errorText(failure) : t('claude.stoppedEarly')
      turn.reject(new AgentRequestError('agent_error', message))
    }
  }

  // Messages.

  private handle(session: Session, message: SdkMessage): void {
    if (session.quiet) return
    followForegroundMessage(session, message, this.context.hooks)
    this.limitsSessions.note(session, message)
    let turn = session.turn
    if (message.type === 'system') {
      const system = message as SystemMessage
      if (system.subtype === 'init') {
        const terminal = system.terminal_slash_commands
        session.terminal = new Set(Array.isArray(terminal) ? (terminal as string[]) : [])
        const skills = system.skills
        if (Array.isArray(skills)) {
          for (const name of skills) {
            if (typeof name === 'string' && name) session.skills.add(name)
          }
        }
        collectCapabilities(system.capabilities, session.capabilities)
        const version = session.version ?? system.claude_code_version
        if (typeof version === 'string') {
          if (session.cli === this.cli) this.cliVersion = version
          this.terminalCommands.remember(version, session.terminal)
        }
        this.publishCommands(session)
        // 后台任务 / Monitor 完成后 Claude Code 可能在不重发 session_state_changed: running 的情况下
        // 直接以 system/init 启动后续回合（即便上一轮结束前已发过 idle 使 session.busy 为 false）。
        if (turn && (turn.awaitingSteer || turn.resultSettling)) {
          const resumed = resumeTurnActivity(turn)
          if (resumed) this.tellTurn(session, resumed)
        } else if (
          !turn &&
          !session.options.hidden &&
          (session.busy ||
            session.totals !== undefined ||
            session.mapper.holdsIdleBack() ||
            session.wakeupHandoff !== null)
        ) {
          turn = this.agentTurn(session)
        }
      } else if (system.subtype === 'commands_changed' && Array.isArray(system.commands)) {
        session.commands = system.commands as SlashCommandInfo[]
        this.publishCommands(session)
      } else if (system.subtype === 'session_state_changed') {
        session.states = true
        session.busy = system.state !== 'idle'
        if (system.state === 'running') {
          if (turn) {
            turn.running = true
            if (turn.awaitingSteer || turn.resultSettling) {
              const resumed = resumeTurnActivity(turn)
              if (resumed) this.tellTurn(session, resumed)
            }
          } else if (!session.options.hidden) {
            this.agentTurn(session)
          }
        } else if (system.state === 'requires_action') {
          if (turn) {
            turn.running = true
            if (turn.awaitingSteer || turn.resultSettling) {
              const resumed = resumeTurnActivity(turn)
              if (resumed) this.tellTurn(session, resumed)
            }
          }
        } else if (system.state === 'idle' && turn?.running) {
          if (
            !turn.cancelled &&
            (turn.awaitingSteer || (!turn.resultSettling && turn.pendingSteers.size > 0))
          ) {
            // An intermediate `idle` right after a steer or pre-steer segment must not end the
            // turn prematurely; wait briefly for Claude Code to start the steered turn.
            turn.awaitingSteer = true
            this.armSteerIdleTimer(session, turn)
          } else {
            this.settle(session)
          }
        }
        return
      } else if (system.subtype === 'task_started' && typeof system.task_id === 'string') {
        if (system.task_type === 'local_agent' || typeof system.subagent_type === 'string') {
          this.children.set(system.task_id, session.id)
        }
      } else if (system.subtype === 'status' && typeof system.permissionMode === 'string') {
        this.setChoice(session, 'mode', system.permissionMode)
      } else if (system.subtype === 'model_refusal_fallback') {
        const { scope, direction, fallback_model: fallback } = system as ModelRefusalFallbackMessage
        // Claude Code itself goes on with that model, unless only one answer came from it.
        if (scope !== 'local' && direction !== 'revert' && typeof fallback === 'string' && fallback)
          this.takeModel(session, fallback)
      } else if (system.subtype === 'elicitation_complete') {
        this.pageDone(message as ElicitationCompleteMessage)
      } else if (system.subtype === 'thinking_tokens') {
        if (!system.agent_id && !system.parent_tool_use_id) turn?.onActivity?.()
      } else if (system.subtype === 'session_title_changed') {
        if (session.options.hidden) return
      }
    } else if (message.type === 'command_lifecycle') {
      handleCommandLifecycle(session, turn, message as CommandLifecycleMessage)
      return
    } else if (message.type === 'user') {
      const user = message as UserMessage
      if (user.isReplay) markSteersRead(session, [user.uuid])
      // 某些 CLI 路径在后台任务完成后可能跳过 init/running 直接回放 <task-notification> 唤醒新一轮。
      if (!turn && !session.options.hidden && isTaskNotificationUser(user)) {
        turn = this.agentTurn(session)
      }
      if (
        turn &&
        !user.parent_tool_use_id &&
        !user.agent_id &&
        user.isReplay &&
        typeof user.uuid === 'string' &&
        turn.pendingSteers.has(user.uuid) &&
        (turn.awaitingSteer || turn.resultSettling)
      ) {
        resumeTurnActivity(turn, true)
      }
      if (turn) noteRetry(turn, user)
    } else if (message.type === 'assistant') {
      const assistant = message as AssistantMessage
      const top = !assistant.parent_tool_use_id && !assistant.agent_id
      const synthetic = assistant.message.model === SYNTHETIC_MODEL
      if (!turn && top && !synthetic && !session.options.hidden) {
        turn = this.agentTurn(session)
      }
      if (turn && top && !synthetic && (turn.awaitingSteer || turn.resultSettling)) {
        const resumed = resumeTurnActivity(turn)
        if (resumed) this.tellTurn(session, resumed)
      }
      if (synthetic || assistant.error) {
        const blocks = Array.isArray(assistant.message.content) ? assistant.message.content : []
        const text = blocks
          .flatMap((block) =>
            block.type === 'text' && typeof (block as { text?: unknown }).text === 'string'
              ? [(block as { text: string }).text]
              : [],
          )
          .join('\n')
        if (turn && top) {
          turn.notice = text || assistant.error || null
          turn.failure = assistant.error ?? null
          turn.lastReply = null
        }
        if (synthetic && assistant.error) {
          // The error is the turn's; of a refusal, which ends the turn without one, a notice says why.
          if (top && !turn?.texts) {
            for (const delivery of session.mapper.live(message) ?? []) this.deliver(delivery)
          }
          return
        }
      }
      session.ignoreSdkCost ||= nonClaude(assistant.message.model ?? null)
      if (top && !synthetic) {
        if (assistant.message.model) session.model = assistant.message.model
        if (typeof assistant.uuid === 'string' && assistant.uuid !== '') {
          const rawId = assistant.message.id
          const rememberedId = typeof rawId === 'string' && rawId !== '' ? rawId : assistant.uuid
          session.uuids.set(rememberedId, assistant.uuid)
        }
        const contentBlocks = Array.isArray(assistant.message.content)
          ? assistant.message.content
          : []
        const textBlocks = contentBlocks.flatMap((block) =>
          block.type === 'text' &&
          typeof (block as { text?: unknown }).text === 'string' &&
          (block as { text: string }).text !== ''
            ? [(block as { text: string }).text]
            : [],
        )
        const text = textBlocks.join('')
        if (turn && !assistant.error) {
          turn.notice = null
          turn.failure = null
          const hasToolUse = contentBlocks.some(
            (block) => block.type === 'tool_use' || block.type === 'mcp_tool_use',
          )
          const messageId = assistant.message.id ?? ''
          if (turn.lastReply && messageId !== '' && turn.lastReply.messageId === messageId) {
            if (textBlocks.length > 0) {
              turn.lastReply.blocks.push(...textBlocks)
              turn.lastReply.lastFrameBlocks = [...textBlocks]
            }
            if (hasToolUse) turn.lastReply.hasToolUse = true
          } else {
            turn.lastReply = {
              messageId,
              blocks: [...textBlocks],
              lastFrameBlocks: [...textBlocks],
              streamedBlocks: [],
              hasToolUse,
            }
          }
        }
        if (text) {
          turn?.texts?.push(text)
          turn?.onActivity?.()
          this.noteTitle(session, text)
        }
      }
    } else if (message.type === 'result') {
      if (turn) turn.running = true
      this.result(session, message as ResultMessage)
      return
    } else if (message.type === 'prompt_suggestion') {
      this.suggested(session, message as PromptSuggestionMessage)
      return
    } else if (message.type === 'stream_event') {
      const stream = message as StreamEvent
      const event = stream.event
      const top = !stream.parent_tool_use_id && !stream.agent_id
      if (!turn && top && event.type === 'message_start' && !session.options.hidden) {
        turn = this.agentTurn(session)
      }
      if (turn && top) {
        if (
          (turn.awaitingSteer || turn.resultSettling) &&
          event.message?.model !== SYNTHETIC_MODEL &&
          (event.type === 'message_start' ||
            event.type === 'content_block_start' ||
            event.type === 'content_block_delta')
        ) {
          const resumed = resumeTurnActivity(turn)
          if (resumed) this.tellTurn(session, resumed)
        }
        if (event.type === 'message_start') {
          if (event.message?.model === SYNTHETIC_MODEL) {
            turn.lastReply = null
          } else if (event.message) {
            turn.lastReply = {
              messageId: typeof event.message.id === 'string' ? event.message.id : '',
              blocks: [],
              lastFrameBlocks: [],
              streamedBlocks: [],
              hasToolUse: false,
            }
          }
        } else if (event.type === 'content_block_start' && turn.lastReply) {
          const blockType = event.content_block?.type
          if (blockType === 'tool_use' || blockType === 'mcp_tool_use') {
            turn.lastReply.hasToolUse = true
          } else if (blockType === 'text') {
            const initial =
              typeof (event.content_block as { text?: unknown }).text === 'string'
                ? (event.content_block as { text: string }).text
                : ''
            turn.lastReply.streamedBlocks.push(initial)
          }
        } else if (
          event.type === 'content_block_delta' &&
          event.delta?.type === 'text_delta' &&
          event.delta.text &&
          turn.lastReply
        ) {
          turn.notice = null
          turn.failure = null
          if (turn.lastReply.streamedBlocks.length === 0) {
            turn.lastReply.streamedBlocks.push(event.delta.text)
          } else {
            turn.lastReply.streamedBlocks[turn.lastReply.streamedBlocks.length - 1] +=
              event.delta.text
          }
        }
      }
      if (
        turn?.onActivity &&
        top &&
        (event.type === 'message_start' ||
          event.type === 'content_block_start' ||
          event.type === 'content_block_delta')
      ) {
        turn.onActivity()
      }
      if (
        turn?.onText &&
        top &&
        event.type === 'content_block_delta' &&
        event.delta?.type === 'text_delta'
      ) {
        if (event.delta.text) turn.onText(event.delta.text)
      }
    }
    if (turn?.texts) return
    const holdWakeup = this.shouldHoldWakeupHandoff(session, message)
    const deliveries = session.mapper.live(message)
    if (deliveries === null) {
      const what =
        'subtype' in message && message.subtype
          ? `${message.type}/${message.subtype}`
          : message.type
      this.context.hooks.ignored(session.id, what)
      return
    }
    const isTitleChange =
      message.type === 'system' && (message as SystemMessage).subtype === 'session_title_changed'
    for (const delivery of deliveries) {
      const wrapped = isTitleChange
        ? {
            ...delivery,
            map: (ctx: MapperContext): MapperOutput => {
              const mapped = delivery.map(ctx)
              if (
                mapped.effects.some((effect) => effect.kind === 'title' && effect.title !== null)
              ) {
                // Claude Code already pushed a title; stop local generation from clobbering it.
                session.titleText = null
                session.titleForRev = null
              }
              return mapped
            },
          }
        : delivery
      this.deliverWithWakeupHandoff(session, wrapped, holdWakeup)
    }
  }

  /** 判断当前系统事件是否表示回合间隙有后台任务自然结束，需要短暂保活等待 Claude Code 推送唤醒回合。 */
  private shouldHoldWakeupHandoff(session: Session, message: SdkMessage): boolean {
    if (message.type !== 'system') return false
    const system = message as SystemMessage
    if (system.subtype === 'task_notification') {
      const taskId = typeof system.task_id === 'string' ? system.task_id : null
      const manuallyStopped = taskId !== null && session.stoppedTasks.delete(taskId)
      if (
        session.turn ||
        session.options.hidden ||
        this.done ||
        this.wakeupHandoffMs <= 0 ||
        manuallyStopped ||
        system.status === 'stopped' ||
        system.reason === 'unfinished_at_resume' ||
        system.reason === 'worker_restart'
      ) {
        return false
      }
      return true
    }
    if (system.subtype === 'task_updated') {
      const taskId = typeof system.task_id === 'string' ? system.task_id : null
      const patch =
        typeof system.patch === 'object' && system.patch !== null && !Array.isArray(system.patch)
          ? (system.patch as Record<string, unknown>)
          : null
      const status = patch?.status
      if (status === 'killed') {
        if (taskId !== null) session.stoppedTasks.delete(taskId)
        return false
      }
      if (status !== 'completed' && status !== 'failed') return false
      const manuallyStopped = taskId !== null && session.stoppedTasks.delete(taskId)
      if (
        session.turn ||
        session.options.hidden ||
        this.done ||
        this.wakeupHandoffMs <= 0 ||
        manuallyStopped
      ) {
        return false
      }
      return true
    }
    if (system.subtype === 'background_tasks_changed' && Array.isArray(system.tasks)) {
      const liveIds = new Set<string>()
      for (const item of system.tasks) {
        const id =
          typeof item === 'object' && item !== null && 'task_id' in item
            ? (item as { task_id?: unknown }).task_id
            : null
        if (typeof id === 'string') liveIds.add(id)
      }
      let clearedStopped = false
      for (const id of [...session.stoppedTasks]) {
        if (!liveIds.has(id)) {
          session.stoppedTasks.delete(id)
          clearedStopped = true
        }
      }
      if (
        session.turn ||
        session.options.hidden ||
        this.done ||
        this.wakeupHandoffMs <= 0 ||
        clearedStopped
      ) {
        return false
      }
      return true
    }
    return false
  }

  /** 投递映射结果并在需要时对回合间隙的 `backgroundRunning: false` 挂载短暂唤醒交接保护。 */
  private deliverWithWakeupHandoff(
    session: Session,
    delivery: Delivery,
    holdWakeup: boolean,
  ): void {
    const bg = delivery.sessionId === session.id ? delivery.backgroundRunning : undefined
    if (bg) {
      if (bg.running) {
        this.clearWakeupHandoff(session)
        this.deliver(delivery)
        return
      }
      if (
        !session.turn &&
        !session.options.hidden &&
        !this.done &&
        (holdWakeup || session.wakeupHandoff !== null)
      ) {
        session.deferredIdleBackground = { listed: bg.listed }
        if (!session.wakeupHandoff) {
          const timer = setTimeout(() => {
            if (session.wakeupHandoff !== timer) return
            session.wakeupHandoff = null
            const deferred = session.deferredIdleBackground
            session.deferredIdleBackground = null
            if (this.done || this.sessions.get(session.id) !== session || !deferred) return
            this.deliver({
              sessionId: session.id,
              backgroundRunning: { running: false, listed: deferred.listed },
              map: () => ({
                patches: [],
                effects: [{ kind: 'backgroundRunning', running: false, listed: deferred.listed }],
              }),
            })
          }, this.wakeupHandoffMs)
          timer.unref?.()
          session.wakeupHandoff = timer
        }
        return
      }
      this.clearWakeupHandoff(session)
    }
    this.deliver(delivery)
  }

  /** 取消唤醒交接保护定时器并丢弃暂缓的空闲通知（用于新后台任务启动或会话关闭）。 */
  private clearWakeupHandoff(session: Session): void {
    if (session.wakeupHandoff) {
      clearTimeout(session.wakeupHandoff)
      session.wakeupHandoff = null
    }
    session.deferredIdleBackground = null
  }

  /** 新回合已正式启动时释放交接保护，并补发暂缓的 `backgroundRunning: false`。 */
  private flushWakeupHandoff(session: Session): void {
    if (session.wakeupHandoff) {
      clearTimeout(session.wakeupHandoff)
      session.wakeupHandoff = null
    }
    const deferred = session.deferredIdleBackground
    session.deferredIdleBackground = null
    if (!deferred || this.done) return
    this.deliver({
      sessionId: session.id,
      backgroundRunning: { running: false, listed: deferred.listed },
      map: () => ({
        patches: [],
        effects: [{ kind: 'backgroundRunning', running: false, listed: deferred.listed }],
      }),
    })
  }

  /** Finds the running totals a resumed session goes on from, for its first result. */
  private async inheritTotals(
    session: Session,
    live: Record<string, ModelUsage> | null,
  ): Promise<void> {
    session.inherited = live
    if (live) return
    try {
      const root = path.join(this.configFolder(), 'projects')
      const file = await findClaudeTranscript(root, session.cwd, session.id)
      if (file) session.inherited = await lastRunningTotal(file, session.id)
    } catch (error) {
      this.context.hooks.log(
        'warn',
        `Could not read the running totals of ${session.id}: ${errorText(error)}`,
      )
    }
  }

  private result(session: Session, result: ResultMessage): void {
    const turn = session.turn
    const totals = result.modelUsage ?? {}
    const spent =
      session.totals === undefined && session.resumed
        ? spentSinceResume(totals, session.inherited, result.usage, session.model)
        : spentSince(totals, session.totals ?? {})
    session.totals = totals
    session.ignoreSdkCost ||= Object.keys({ ...session.inherited, ...totals }).some(nonClaude)
    for (const [model, usage] of Object.entries(totals)) {
      const size = positiveContextWindow(usage.contextWindow)
      // A window equal to the auto-compact one may be clamped to it, so it says nothing sure.
      if (size === null || size === autoCompactWindow(session.compact, model)) continue
      this.modelWindows.set(modelWindowKey(session, model), size)
    }
    const mainModel = mainModelWithSuffix(session, session.model)
    const resolved = mainModel ? this.resolveWindow(session, mainModel, true) : null
    const cost = session.ignoreSdkCost ? null : (result.total_cost_usd ?? undefined)
    this.deliver({ sessionId: session.id, map: (ctx) => usageOutput(ctx, cost, resolved) })
    for (const delivery of session.mapper.resized()) this.deliver(delivery)
    const claimed = turn?.models ?? session.unclaimed
    for (const [model, tokens] of spent) {
      claimed.set(model, addTokenTotals(claimed.get(model) ?? null, tokens))
    }
    if (!turn) return
    for (const [model, tokens] of session.unclaimed) {
      turn.models.set(model, addTokenTotals(turn.models.get(model) ?? null, tokens))
    }
    session.unclaimed.clear()
    turn.tokens = addTokenTotals(turn.tokens, tokenTotals(result.usage ?? {}))
    // A steered turn runs on after the part the steering stopped, so its latest result says.
    const aborted =
      result.terminal_reason === 'aborted_streaming' || result.terminal_reason === 'aborted_tools'
    const resultUuids = resultMessageUuids(result)
    markSteersRead(session, resultUuids)
    if (resultUuids.length > 0) {
      for (const uuid of resultUuids) turn.pendingSteers.delete(uuid)
    } else if (!aborted) {
      // Older CLIs without `user_message_uuid(s)` cannot distinguish pre-steer from post-steer
      // completed results, so a non-aborted result completes any pending steers.
      turn.pendingSteers.clear()
    }
    const waitingForSteer =
      !turn.cancelled && turn.pendingSteers.size > 0 && (aborted || resultUuids.length > 0)
    const { lastReply, failure } = turn
    const tools = takeUncheckedRetry(turn, result)
    // Only recover a user's reply. Autonomous wakeups and internal callers keep their errors.
    const skipped =
      session.options.hidden || turn.byAgent || turn.texts || turn.onText ? null : tools
    turn.error = null
    if (turn.cancelled || aborted) {
      turn.stopReason = 'cancelled'
      turn.lastReply = null
    } else if (result.stop_reason === 'max_tokens') turn.stopReason = 'max_tokens'
    else if (result.stop_reason === 'refusal') turn.stopReason = 'refusal'
    else if (result.subtype === 'error_max_turns' || result.subtype === 'error_max_budget_usd') {
      turn.stopReason = 'max_turn_requests'
    } else if (result.is_error && !isFalseErrorClaudeResult(result, lastReply, failure, skipped)) {
      const text =
        (result.subtype === 'success' ? result.result : result.errors?.join('\n')) ||
        turn.notice ||
        result.subtype
      turn.error = this.requestError(session, turn, text)
      if (turn.error.code === RESOURCE_NOT_FOUND) session.stale = true
    } else {
      if (skipped) this.deliver(session.mapper.uncheckedRetry(skipped))
      if (result.is_error) {
        this.context.hooks.log(
          'warn',
          `Ignoring false is_error on completed Claude Code result for session ${session.id} (stop_reason=${String(result.stop_reason)}, terminal_reason=${String(result.terminal_reason ?? '')})`,
        )
      }
      turn.stopReason = 'end_turn'
    }
    if (waitingForSteer) {
      this.deliver({ sessionId: session.id, map: (ctx) => preSteerResult(ctx, aborted) })
      // Do not settle on an aborted pre-steer segment or on a completed result whose explicit
      // `user_message_uuid(s)` proves it finished before an injected steer was consumed.
      turn.lastReply = null
      turn.resultSettling = false
      turn.awaitingSteer = true
      if (turn.resultIdleTimer) {
        clearTimeout(turn.resultIdleTimer)
        turn.resultIdleTimer = null
      }
      if (!session.states || !session.busy) {
        this.armSteerIdleTimer(session, turn)
      }
      return
    }
    turn.awaitingSteer = false
    if (turn.steerIdleTimer) {
      clearTimeout(turn.steerIdleTimer)
      turn.steerIdleTimer = null
    }
    // 不发送状态事件的旧版 CLI、收到 result 时已处于 idle 的会话、主动中断的回合，
    // 以及仍有活跃后台任务/子代理（可能延后 idle）的回合，都在 result 到达时立即结算。
    if (
      !session.states ||
      !session.busy ||
      turn.cancelled ||
      (!aborted && session.mapper.holdsIdleBack())
    ) {
      this.settle(session)
      return
    }
    turn.resultSettling = true
    this.armResultIdleTimer(session, turn)
  }

  private armResultIdleTimer(session: Session, turn: Turn): void {
    if (turn.resultIdleTimer) {
      clearTimeout(turn.resultIdleTimer)
      turn.resultIdleTimer = null
    }
    if (this.done || this.postResultIdleMs <= 0) return
    const timer = setTimeout(() => {
      if (turn.resultIdleTimer !== timer) return
      turn.resultIdleTimer = null
      if (
        this.done ||
        this.sessions.get(session.id) !== session ||
        session.turn !== turn ||
        !turn.resultSettling ||
        turn.awaitingSteer
      ) {
        return
      }
      this.context.hooks.log(
        'warn',
        `Claude Code session ${session.id} did not emit session_state_changed: idle within ${this.postResultIdleMs}ms after result; settling turn`,
      )
      this.settle(session)
    }, this.postResultIdleMs)
    timer.unref?.()
    turn.resultIdleTimer = timer
  }

  private armSteerIdleTimer(session: Session, turn: Turn): void {
    if (turn.steerIdleTimer) {
      clearTimeout(turn.steerIdleTimer)
      turn.steerIdleTimer = null
    }
    if (this.done || this.steerIdleGraceMs <= 0) return
    const timer = setTimeout(() => {
      if (turn.steerIdleTimer !== timer) return
      turn.steerIdleTimer = null
      if (
        this.done ||
        this.sessions.get(session.id) !== session ||
        session.turn !== turn ||
        !turn.awaitingSteer
      ) {
        return
      }
      turn.awaitingSteer = false
      turn.pendingSteers.clear()
      this.context.hooks.log(
        'warn',
        `Claude Code session ${session.id} stayed idle for ${this.steerIdleGraceMs}ms while awaiting steered follow-up; settling turn`,
      )
      this.settle(session)
    }, this.steerIdleGraceMs)
    timer.unref?.()
    turn.steerIdleTimer = timer
  }

  private turnResult(turn: Turn, stopReason: PromptResult['stopReason']): PromptResult {
    const models: ModelTokens[] = [...turn.models].map(([model, tokens]) => ({ model, tokens }))
    return { stopReason, tokens: turn.tokens, models }
  }

  private settle(session: Session): void {
    const turn = session.turn
    if (!turn) return
    session.turn = null
    clearTurnTimers(turn)
    turn.resultSettling = false
    turn.awaitingSteer = false
    settleTurnSteers(session, turn)
    for (const delivery of session.mapper.workSettled()) this.deliver(delivery)
    if (turn.error && !turn.cancelled) {
      // A turn that failed for its sign-in or key reopens its query, which reads them again.
      if (turn.error.kind === 'auth_required' || isProviderKeyError(turn.error)) {
        session.stale = true
      }
      turn.reject(turn.error)
      return
    }
    if (!turn.cancelled) session.options = { ...session.options, folderMoved: false }
    turn.resolve(this.turnResult(turn, turn.cancelled ? 'cancelled' : turn.stopReason))
    if (!turn.texts && !session.options.hidden) void this.title(session)
  }

  /**
   * The session's title: one Claude Code stored, or one generated from the message. Nothing is
   * asked again for text that already came back empty; a failure or a title that only repeats the
   * message leaves a later call, such as the end of the turn, to try again.
   */
  private title(session: Session): Promise<void> {
    if (session.titleText === null || session.options.hidden) return Promise.resolve()
    if (session.titleText.trim().length < TITLE_MINIMUM) return Promise.resolve()
    if (session.titleForRev === session.titleRev) return Promise.resolve()
    if (session.titling) return session.titling.then(() => this.title(session))
    const run = this.askTitle(session).finally(() => {
      if (session.titling === run) session.titling = null
    })
    session.titling = run
    return run
  }

  private canGenerateSessionTitle(session: Session): boolean {
    return canUseClaudeGenerateSessionTitle({
      ...session.titleConfig,
      choiceModel: session.choices.model,
      observedModel: session.model,
      listedModels: session.models,
      nativeTitleFailed: session.nativeTitleFailed,
    })
  }

  private emitTitleFallback(session: Session): void {
    this.deliver({
      sessionId: session.id,
      map: () => ({ patches: [], effects: [{ kind: 'titleFallback' }] }),
    })
  }

  /** Asks once. A title is kept only once it is accepted, so a failed ask can be repeated. */
  private async askTitle(session: Session): Promise<void> {
    const asked = session.titleText?.trim() ?? ''
    const rev = session.titleRev
    if (asked.length < TITLE_MINIMUM) return
    const sdk = this.requireSdk()
    const query = session.query
    let title: string | null = null
    let generated = false
    let byUser = false
    try {
      const info = await this.withConfigDir(() =>
        sdk.getSessionInfo(session.id, { dir: session.cwd }),
      )
      const stored = info?.customTitle?.trim() ? info.customTitle : null
      if (stored && !repeatsFirstMessage(stored, asked)) {
        title = stored
        byUser = (await this.titleRenamed(session.id, stored)) === true
      }
      if (!title && query?.generateSessionTitle && this.canGenerateSessionTitle(session)) {
        generated = true
        // Not persisted yet: a title that only repeats the message must not block the next ask.
        title = await query.generateSessionTitle(asked, { persist: false })
      }
    } catch (error) {
      const detail = errorText(error)
      this.context.hooks.log('warn', `Could not read the title of ${session.id}: ${detail}`)
      if (
        generated &&
        (session.titleConfig.customGateway || UNRECOGNIZED_MODEL_ERROR.test(detail))
      ) {
        session.nativeTitleFailed = true
        this.emitTitleFallback(session)
      }
      return
    }
    if (session.titleText === null) return
    const value = title ? titleWithoutAhead(title).replace(/\s+/g, ' ').trim() : ''
    if (!value || !this.keepTitle(session, value, asked, byUser)) {
      // The same text gets one answer. Text that arrived while asking, after a repeat, is asked.
      if (!value || session.titleRev === rev) session.titleForRev = session.titleRev
      if (generated && !value && session.titleConfig.customGateway) {
        session.nativeTitleFailed = true
        this.emitTitleFallback(session)
      }
      return
    }
    session.titleText = null
    session.titleForRev = null
    if (!generated) return
    try {
      await query?.renameSession?.(value, session.id)
    } catch (error) {
      this.context.hooks.log(
        'warn',
        `Could not store the title of ${session.id}: ${errorText(error)}`,
      )
    }
  }

  /** Whether the user gave the open session `title` with `/rename`; null when it cannot be read. */
  async titleRenamed(sessionId: string, title: string): Promise<boolean | null> {
    const session = this.sessions.get(sessionId)
    if (!session) return null
    const root = path.join(this.configFolder(), 'projects')
    const file = await findClaudeTranscript(root, session.cwd, sessionId)
    return file === null ? null : titleGivenByUser(file, title).catch(() => null)
  }

  /** Whether `value` says more than the message it came from, and so can replace the title. */
  private keepTitle(session: Session, value: string, asked: string, byUser: boolean): boolean {
    if (repeatsFirstMessage(value, asked)) return false
    let accepted = false
    this.deliver({
      sessionId: session.id,
      map: (ctx) => {
        const firstMessage = firstUserMessage(ctx.thread)
        if (
          repeatsFirstMessage(value, firstMessage) ||
          repeatsFirstMessage(value, asked) ||
          isPreambleSummaryTitle(value, firstMessage)
        ) {
          return { patches: [], effects: [] }
        }
        accepted = true
        const renamed = byUser || renamedByMessage(value, ctx.thread)
        return {
          patches: [{ op: 'session.update', changes: { title: value, updatedAt: ctx.now } }],
          effects: [{ kind: 'title', title: value, ...(renamed ? { byUser: true as const } : {}) }],
        }
      },
    })
    return accepted
  }

  // Routing.

  private deliver(delivery: Delivery, replay = false): void {
    const { sessionId } = delivery
    const target = this.targets.get(sessionId)
    if (target) {
      const context = target.context()
      if (replay && !context.replaying) {
        target.apply(delivery.map({ ...context, replaying: true }))
      } else {
        target.apply(delivery.map(context))
      }
      return
    }
    if (this.unregistered.has(sessionId)) {
      this.context.hooks.ignored(sessionId, 'update for a session Kettu closed')
      return
    }
    const now = Date.now()
    for (const [id, entry] of this.pending) {
      if (now - entry.at > PENDING_TTL_MS) {
        this.pending.delete(id)
        this.context.hooks.ignored(
          id,
          `${entry.items.length} updates for a session Kettu does not have`,
        )
      }
    }
    let entry = this.pending.get(sessionId)
    if (!entry) {
      if (this.pending.size >= PENDING_SESSIONS) {
        this.context.hooks.ignored(sessionId, 'update for an unknown session')
        return
      }
      entry = { at: now, items: [] }
      this.pending.set(sessionId, entry)
    }
    if (entry.items.length < PENDING_DELIVERIES) entry.items.push(delivery)
  }

  register(sessionId: string, target: SessionTarget): void {
    this.targets.set(sessionId, target)
    this.unregistered.delete(sessionId)
    const early = this.pending.get(sessionId)
    if (!early) return
    this.pending.delete(sessionId)
    for (const delivery of early.items) target.apply(delivery.map(target.context()))
  }

  unregister(sessionId: string, target?: SessionTarget, options?: { unload?: boolean }): void {
    if (target && this.targets.get(sessionId) !== target) return
    this.targets.delete(sessionId)
    if (options?.unload) return
    this.pending.delete(sessionId)
    this.unregistered.add(sessionId)
    if (this.unregistered.size > CLOSED_SESSIONS) {
      this.unregistered.delete(this.unregistered.values().next().value!)
    }
  }

  reopen(sessionId: string): void {
    this.unregistered.delete(sessionId)
  }

  rootOf(id: string): string {
    return this.sessions.has(id) ? id : (this.children.get(id) ?? id)
  }

  // Turns.

  /** The session, its query opened again when it ended or its sign-in failed. */
  private ready(sessionId: string): Promise<Session> {
    const existing = this.readying.get(sessionId)
    if (existing) return existing.promise
    const entry: { active: boolean; promise: Promise<Session> } = {
      active: true,
      promise: Promise.resolve() as unknown as Promise<Session>,
    }
    this.readying.set(sessionId, entry)
    entry.promise = this.ensureReady(sessionId, () => entry.active).finally(() => {
      if (this.readying.get(sessionId) === entry) this.readying.delete(sessionId)
    })
    return entry.promise
  }

  private async ensureReady(sessionId: string, isCurrent: () => boolean): Promise<Session> {
    const session = this.sessions.get(sessionId)
    if (!session) {
      throw new AgentRequestError(
        'agent_error',
        t('agentRun.notOpen', { id: sessionId }),
        RESOURCE_NOT_FOUND,
      )
    }
    if (session.query && !session.stale && (session.turn || !(await this.released(session)))) {
      if (this.done) throw this.closedError()
      if (!isCurrent() || this.sessions.get(sessionId) !== session) {
        throw new AgentRequestError(
          'agent_error',
          t('agentRun.notOpen', { id: sessionId }),
          RESOURCE_NOT_FOUND,
        )
      }
      return session
    }
    if (this.done) throw this.closedError()
    if (!isCurrent() || this.sessions.get(sessionId) !== session) {
      throw new AgentRequestError(
        'agent_error',
        t('agentRun.notOpen', { id: sessionId }),
        RESOURCE_NOT_FOUND,
      )
    }
    if (session.options.hidden) {
      throw new AgentRequestError('agent_error', t('agentRun.ended', { id: sessionId }))
    }
    let reopened: Session
    try {
      reopened = await this.open(sessionId, session.cwd, session.options, { resume: true })
    } catch (error) {
      if (!startsAsNew(error, session.options)) throw error
      if (this.done) throw this.closedError()
      if (!isCurrent()) {
        throw new AgentRequestError(
          'agent_error',
          t('agentRun.notOpen', { id: sessionId }),
          RESOURCE_NOT_FOUND,
        )
      }
      reopened = await this.open(sessionId, session.cwd, session.options, { resume: false })
    }
    if (this.done || !isCurrent()) {
      if (this.sessions.get(sessionId) === reopened) this.sessions.delete(sessionId)
      void this.stop(reopened)
      throw this.done
        ? this.closedError()
        : new AgentRequestError(
            'agent_error',
            t('agentRun.notOpen', { id: sessionId }),
            RESOURCE_NOT_FOUND,
          )
    }
    // What the user chose before goes back to the reopened query.
    await this.restoreChoices(reopened, session.choices)
    if (this.done || !isCurrent()) {
      if (this.sessions.get(sessionId) === reopened) this.sessions.delete(sessionId)
      void this.stop(reopened)
      throw this.done
        ? this.closedError()
        : new AgentRequestError(
            'agent_error',
            t('agentRun.notOpen', { id: sessionId }),
            RESOURCE_NOT_FOUND,
          )
    }
    reopened.buildMode = session.buildMode
    reopened.titleText = session.titleText
    return reopened
  }

  /**
   * Whether the hooks and helpers of `cwd`'s own settings may not run: all of them without a gate,
   * and those of settings that could not be read, which may declare some. Only `ask` asks the user.
   */
  private async hooksHeld(
    cwd: string,
    options: SessionOptions,
    settings: { known: boolean; hooks: FolderHooks | null },
    ask: boolean,
  ): Promise<boolean> {
    if (!settings.known) return true
    if (!settings.hooks) return false
    const gate = options.projectHooks
    if (!gate) return true
    try {
      return await (ask ? gate.hold(cwd, settings.hooks) : gate.held(cwd, settings.hooks))
    } catch (error) {
      this.context.hooks.log('warn', `Could not read the answers for ${cwd}: ${errorText(error)}`)
      return true
    }
  }

  /**
   * Whether the user allowed hooks or a server the query was started without since, which a
   * running query never takes up, so it opens again.
   */
  private async released(session: Session): Promise<boolean> {
    const hooks = session.options.projectHooks
    if (session.hooksHeld && session.hooks && hooks) {
      if (!(await hooks.held(session.cwd, session.hooks))) return true
    }
    return false
  }

  private async restoreChoices(session: Session, choices: SessionChoices): Promise<void> {
    const options: [string, keyof SessionChoices][] = [
      [OPTION_IDS.mode, 'mode'],
      [OPTION_IDS.model, 'model'],
      [OPTION_IDS.effort, 'effort'],
      [OPTION_IDS.fast, 'fast'],
      [OPTION_IDS.ultracode, 'ultracode'],
    ]
    for (const [id, key] of options) {
      const value = choices[key]
      const option = session.config.find((item) => item.id === id)
      // The choices, not the option values: an effort left at its default shows the level it runs at.
      if (!option || session.choices[key] === value) continue
      try {
        await this.applyOption(session, id, value)
      } catch (error) {
        this.context.hooks.log('warn', `Could not set ${id} again: ${errorText(error)}`)
      }
    }
  }

  private send(
    session: Session,
    blocks: readonly PromptBlock[],
    at?: 'now' | 'next',
    options?: { quickReply?: true },
  ): string {
    const content = promptContent(blocks)
    this.context.hooks.traffic('out', {
      method: at ? 'steer' : 'prompt',
      sessionId: session.id,
      blocks: content.map((block) => block.type),
      ...(options?.quickReply ? { quickReply: true } : {}),
    })
    const text = withoutAhead(
      blocks.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n'),
    )
    this.noteTitle(session, `\n${text}\n`)
    // Claude Code keeps it as the message's uuid in the transcript, where a rewind finds it.
    const uuid = randomUUID()
    session.input!.push({
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      uuid,
      session_id: session.id,
      ...(at ? { priority: at } : {}),
      ...(options?.quickReply ? { quick_reply: true } : {}),
    })
    return uuid
  }

  private startTurn(
    session: Session,
    texts: string[] | null,
  ): { promise: Promise<PromptResult>; joined: boolean; wasSettling: boolean } {
    const current = session.turn
    // A prompt that crossed a turn Claude Code started joins it, as Claude Code runs them as one.
    if (current?.byAgent && texts === null) {
      const wasSettling = current.resultSettling
      current.byAgent = false
      current.resultSettling = false
      clearTurnTimers(current)
      this.tellTurn(session, { kind: 'agentTurn', phase: 'joined' })
      const promise = new Promise<PromptResult>((resolve, reject) => {
        current.resolve = resolve
        current.reject = reject
      })
      return { promise, joined: true, wasSettling }
    }
    if (current) {
      throw new AgentRequestError('agent_error', t('agentRun.turnRunning'))
    }
    const promise = new Promise<PromptResult>((resolve, reject) => {
      session.turn = newTurn(resolve, reject, texts)
    })
    this.flushWakeupHandoff(session)
    return { promise, joined: false, wasSettling: false }
  }

  /**
   * Claude Code 在两轮用户消息间隙自主拉起的回合（如后台命令、Monitor 或子代理完成后唤醒）。
   * 通知宿主切入运行态，并在交接后释放暂缓的 `backgroundRunning: false`。
   */
  private agentTurn(session: Session): Turn {
    const turn = newTurn(
      (result) => this.tellTurn(session, { kind: 'agentTurn', phase: 'ended', result }),
      (error) => this.tellTurn(session, { kind: 'agentTurn', phase: 'failed', error }),
      null,
    )
    turn.running = true
    turn.byAgent = true
    session.turn = turn
    this.tellTurn(session, { kind: 'agentTurn', phase: 'started' })
    this.flushWakeupHandoff(session)
    return turn
  }

  private tellTurn(session: Session, effect: MapperEffect): void {
    this.deliver({ sessionId: session.id, map: () => ({ patches: [], effects: [effect] }) })
  }

  private beginPendingPrompt(sessionId: string): {
    pending: PendingPrompt
    settled: Promise<null>
  } {
    let resolveSettled!: () => void
    let rejectSettled!: (error: Error) => void
    const settled = new Promise<null>((resolve, reject) => {
      resolveSettled = () => resolve(null)
      rejectSettled = reject
    })
    // Avoid unhandled rejections if ready() settles before close() rejects the pending prompt.
    settled.catch(() => {})
    let done = false
    const pending: PendingPrompt = {
      cancelled: false,
      cancel: () => {
        if (done) return
        done = true
        pending.cancelled = true
        if (this.pendingPrompts.get(sessionId) === pending) this.pendingPrompts.delete(sessionId)
        resolveSettled()
      },
      reject: (error: Error) => {
        if (done) return
        done = true
        if (this.pendingPrompts.get(sessionId) === pending) this.pendingPrompts.delete(sessionId)
        rejectSettled(error)
      },
    }
    this.pendingPrompts.set(sessionId, pending)
    return { pending, settled }
  }

  async prompt(
    sessionId: string,
    prompt: readonly PromptBlock[],
    sent?: (ref: string) => void,
  ): Promise<PromptResult> {
    const current = this.sessions.get(sessionId)
    if (!current) {
      throw new AgentRequestError(
        'agent_error',
        t('agentRun.notOpen', { id: sessionId }),
        RESOURCE_NOT_FOUND,
      )
    }
    if (this.pendingPrompts.has(sessionId) || (current.turn && !current.turn.byAgent)) {
      throw new AgentRequestError('agent_error', t('agentRun.turnRunning'))
    }
    const { pending, settled } = this.beginPendingPrompt(sessionId)
    let session: Session | null
    try {
      const ready = this.ready(sessionId)
      // Avoid unhandled rejections if cancellation settles before a shared reopen fails.
      ready.catch(() => {})
      session = await Promise.race([ready, settled])
    } catch (error) {
      if (this.pendingPrompts.get(sessionId) === pending) this.pendingPrompts.delete(sessionId)
      if (pending.cancelled) return { stopReason: 'cancelled', tokens: null, models: [] }
      throw error
    }
    if (pending.cancelled || !session) {
      if (this.pendingPrompts.get(sessionId) === pending) this.pendingPrompts.delete(sessionId)
      return { stopReason: 'cancelled', tokens: null, models: [] }
    }
    // Hand off synchronously to `startTurn` with no await gap so `cancel()` always sees one.
    if (this.pendingPrompts.get(sessionId) === pending) this.pendingPrompts.delete(sessionId)
    const { promise: turn, joined, wasSettling } = this.startTurn(session, null)
    const uuid = this.send(session, prompt)
    if (joined && session.turn) {
      session.turn.pendingSteers.add(uuid)
      if (wasSettling) session.turn.awaitingSteer = true
    }
    sent?.(uuid)
    // Asked now, not after the turn: a long run would otherwise keep the raw message as its title.
    void this.title(session)
    return turn
  }

  /** Adds text the next title is written from, until one has been accepted. */
  private noteTitle(session: Session, text: string): void {
    if (session.titleText === null || text.trim() === '') return
    session.titleText = `${session.titleText}${text}`.slice(-TITLE_CONTEXT)
    session.titleRev += 1
  }

  async answerQuestion(
    dir: string,
    prompt: readonly PromptBlock[],
    onText: (text: string) => void,
    signal: AbortSignal,
    options?: SideQuestionOverrides,
  ): Promise<string> {
    return (await this.answerQuestionWithUsage(dir, prompt, onText, signal, options)).text
  }

  async answerQuestionWithUsage(
    dir: string,
    prompt: readonly PromptBlock[],
    onText: (text: string) => void,
    signal: AbortSignal,
    options?: SideQuestionOverrides,
  ): Promise<{ text: string; model: string | null }> {
    const sessionId = randomUUID()
    const openOpts = options?.providerLaunch
      ? { hidden: 'sample' as const, providerLaunch: options.providerLaunch }
      : { hidden: 'sample' as const }
    const session = await this.open(sessionId, dir, openOpts, { resume: false })
    const cancel = (): void => void this.cancel(sessionId).catch(() => {})
    try {
      signal.throwIfAborted()
      if (options) {
        await applyClaudeAnswerOverrides(
          session,
          options,
          signal,
          (optionId, value) => this.applyOption(session, optionId, value),
          (message) => this.context.hooks.log('warn', message),
        )
      }
      signal.throwIfAborted()
      const texts: string[] = []
      const turn = this.startTurn(session, texts).promise
      session.turn!.onText = onText
      signal.addEventListener('abort', cancel, { once: true })
      this.send(session, prompt)
      const result = await turn
      if (result.stopReason === 'cancelled') throw new Error(t('agentRun.questionCancelled'))
      const model = resolvedClaudeAnswerModel(result.models, session.config, options)
      return { text: texts.join('\n\n'), model }
    } finally {
      signal.removeEventListener('abort', cancel)
      await this.removeHidden(sessionId)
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
    const current = this.sessions.get(sessionId)
    if (!current) {
      throw new AgentRequestError(
        'agent_error',
        t('agentRun.notOpen', { id: sessionId }),
        RESOURCE_NOT_FOUND,
      )
    }
    if (this.pendingPrompts.has(sessionId) || current.turn) {
      throw new AgentRequestError('agent_error', t('agentRun.turnRunning'))
    }
    const { pending, settled } = this.beginPendingPrompt(sessionId)
    let session: Session | null
    try {
      const ready = this.ready(sessionId)
      ready.catch(() => {})
      session = await Promise.race([ready, settled])
    } catch (error) {
      if (this.pendingPrompts.get(sessionId) === pending) this.pendingPrompts.delete(sessionId)
      if (pending.cancelled) {
        return {
          texts: [],
          tokens: null,
          model: current.model ?? null,
          models: [],
          durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
          coldStartMs: null,
        }
      }
      throw error
    }
    if (pending.cancelled || !session) {
      if (this.pendingPrompts.get(sessionId) === pending) this.pendingPrompts.delete(sessionId)
      return {
        texts: [],
        tokens: null,
        model: current.model ?? null,
        models: [],
        durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
        coldStartMs: null,
      }
    }
    if (this.pendingPrompts.get(sessionId) === pending) this.pendingPrompts.delete(sessionId)
    const texts: string[] = []
    const turn = this.startTurn(session, texts).promise
    if (session.turn && options?.onActivity) session.turn.onActivity = options.onActivity
    this.send(session, typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : prompt)
    const result = await turn
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt))
    const model = result.models[0]?.model ?? session.model ?? null
    return {
      texts,
      tokens: result.tokens,
      model,
      models: result.models,
      durationMs,
      coldStartMs: null,
    }
  }

  async steer(
    sessionId: string,
    prompt: readonly PromptBlock[],
    options?: PromptOptions,
  ): Promise<'injected' | 'promptRequired'> {
    const session = this.sessions.get(sessionId)
    if (!canSteer(this.done, session)) return 'promptRequired'
    if (options?.quiet) return leaveNote(session.turn!, prompt)
    dispatchSteer(session, prompt, options, (at, opts) => this.send(session, prompt, at, opts))
    return 'injected'
  }

  promoteSteer(
    sessionId: string,
    messageRef: string,
  ): Promise<{ interrupted: boolean; ref?: string }> {
    const session = this.sessions.get(sessionId)
    return promoteQuickReply(
      () => this.done,
      session,
      messageRef,
      (prompt, at) => this.send(session!, prompt, at),
      session && !session.options.hidden
        ? (item) => this.targets.get(session.id)?.requeue?.([item])
        : undefined,
    )
  }

  async cancel(sessionId: string): Promise<void> {
    const root = this.children.get(sessionId)
    if (root) {
      await this.sessions.get(root)?.query?.stopTask(sessionId)
      return
    }
    const pending = this.pendingPrompts.get(sessionId)
    if (pending) {
      pending.cancel()
    }
    const session = this.sessions.get(sessionId)
    if (!session?.turn || !session.query) return
    const turn = session.turn
    const wasSettling = turn.resultSettling
    turn.cancelled = true
    turn.awaitingSteer = false
    turn.pendingSteers.clear()
    cancelSteerState(session)
    clearTurnTimers(turn)
    if (wasSettling) {
      this.settle(session)
      return
    }
    this.context.hooks.traffic('out', { method: 'interrupt', sessionId })
    withdrawSteers(session, session.query)
    await session.query.interrupt()
    if (session.turn === turn && !session.busy) {
      this.settle(session)
    }
  }

  cancelTaskPrompt(sessionId: string, taskId: string): string | null {
    return this.sessions.get(sessionId)?.mapper.scheduled.cancelPrompt(taskId) ?? null
  }

  async stopTask(sessionId: string, taskId: string): Promise<void> {
    const session = this.sessions.get(sessionId)
    const query = session?.query
    if (!session || !query) {
      throw new AgentRequestError('agent_error', t('agentRun.notRunning', { agent: 'Claude Code' }))
    }
    this.context.hooks.traffic('out', { method: 'stopTask', sessionId, taskId })
    session.stoppedTasks.add(taskId)
    try {
      await query.stopTask(taskId)
    } catch (error) {
      session.stoppedTasks.delete(taskId)
      throw error
    }
  }

  async taskOutput(
    sessionId: string,
    taskId: string,
  ): Promise<{ output: string; truncated: boolean }> {
    const query = this.sessions.get(sessionId)?.query
    if (!query) {
      throw new AgentRequestError('agent_error', t('agentRun.notRunning', { agent: 'Claude Code' }))
    }
    if (!query.getTaskOutput) {
      throw new AgentRequestError('agent_error', t('claude.noTaskOutput'))
    }
    const read = await query.getTaskOutput(taskId)
    const output = typeof read.output === 'string' ? read.output : ''
    const cut = output.length > TASK_OUTPUT_LIMIT
    return {
      output: cut ? output.slice(-TASK_OUTPUT_LIMIT) : output,
      truncated: cut || read.truncated === true,
    }
  }

  async sideQuestion(
    sessionId: string,
    ask: SideQuestion,
    events: SideAnswerEvents,
    signal: AbortSignal,
  ): Promise<SideAnswer> {
    const session = await this.ready(sessionId)
    const query = session.query
    if (!query) {
      throw new AgentRequestError('agent_error', t('agentRun.notRunning', { agent: 'Claude Code' }))
    }
    if (!query.askSideQuestion) throw new SideQuestionUnsupported()
    if (ask.images && ask.images.length > 0) {
      throw new SideQuestionUnsupported('Claude Code side questions do not accept images')
    }
    if (sideOverridesDiffer(session.config, ask)) {
      throw new SideQuestionUnsupported(
        'Claude Code native side questions cannot override model, effort, or fast mode',
      )
    }
    this.context.hooks.traffic('out', { method: 'askSideQuestion', sessionId })
    const history = ask.history.map((turn) => ({ question: turn.question, response: turn.answer }))
    const answer = await query.askSideQuestion(nativeSidePrompt(ask.question), {
      ...(history.length > 0 ? { history } : {}),
      signal,
    })
    if (!answer || typeof answer.response !== 'string') return { text: '', synthetic: true }
    if (answer.synthetic) return { text: answer.response, synthetic: true }
    events.text(answer.response)
    return { text: answer.response, synthetic: false, model: activeConfigModel(session.config) }
  }

  // Options.

  async setMode(sessionId: string, modeId: string): Promise<void> {
    await this.setConfigOption(sessionId, MODE_OPTION_ID, modeId)
  }

  async setConfigOption(
    sessionId: string,
    optionId: string,
    value: string | boolean,
  ): Promise<ConfigOption[]> {
    const session = await this.ready(sessionId)
    await this.applyOption(session, optionId, value)
    return session.config
  }

  async setPromptSuggestionsPaused(sessionId: string, paused: boolean): Promise<void> {
    const session = this.sessions.get(sessionId)
    if (!session?.suggestionsEnabled || session.suggestionsPaused === paused) return
    const query = session.query
    if (!query?.setPromptSuggestionsPaused) return
    session.suggestionsPaused = paused
    try {
      await query.setPromptSuggestionsPaused(paused)
    } catch {
      // Older Claude Code CLIs reject unknown control requests; revert state and ignore quietly.
      session.suggestionsPaused = !paused
    }
  }

  private async applyOption(
    session: Session,
    optionId: string,
    value: string | boolean,
  ): Promise<void> {
    const query = session.query!
    switch (optionId) {
      case OPTION_IDS.mode:
        if (typeof value !== 'string' || !session.modes.includes(value as PermissionMode)) break
        await query.setPermissionMode(value as PermissionMode)
        this.setChoice(session, 'mode', value)
        return
      case OPTION_IDS.model: {
        if (typeof value !== 'string') break
        const resolved =
          value === DEFAULT_MODEL
            ? DEFAULT_MODEL
            : (resolveListedModel(session.models, value, { allowDefault: true })?.value ?? value)
        await query.setModel(resolved === DEFAULT_MODEL ? undefined : resolved)
        session.choices.model = resolved
        // The effort and fast mode a model offers are its own: a chosen effort it lacks goes to the
        // nearest lower level it offers, else to its default.
        const levels =
          session.customEffortLevels !== undefined
            ? [...session.customEffortLevels]
            : effortLevelsForModel(session.models, resolved)
        const effort = session.choices.effort
        if (effort !== DEFAULT_EFFORT && !levels.includes(effort)) {
          const carried = carriedEffort(levels, effort)
          try {
            await this.applyFlags(session, { effortLevel: carried })
            session.choices.effort = carried ?? DEFAULT_EFFORT
          } catch (error) {
            this.context.hooks.log(
              'warn',
              carried === null
                ? `Could not clear effort ${effort}: ${errorText(error)}`
                : `Could not carry effort ${effort}: ${errorText(error)}`,
            )
          }
        }
        session.config = buildConfig(
          session.models,
          session.choices,
          session.modes,
          session.ultracodeDefault,
          session.inheritedEffort,
          session.customEffortLevels,
        )
        return
      }
      case OPTION_IDS.effort:
        if (typeof value !== 'string') break
        await this.applyFlags(session, { effortLevel: value === DEFAULT_EFFORT ? null : value })
        session.choices.effort = value
        session.config = buildConfig(
          session.models,
          session.choices,
          session.modes,
          session.ultracodeDefault,
          session.inheritedEffort,
          session.customEffortLevels,
        )
        return
      case OPTION_IDS.fast:
        await this.applyFlags(session, { fastMode: value === true })
        session.choices.fast = value === true
        session.config = buildConfig(
          session.models,
          session.choices,
          session.modes,
          session.ultracodeDefault,
          session.inheritedEffort,
          session.customEffortLevels,
        )
        return
      case OPTION_IDS.ultracode: {
        if (value !== 'default' && typeof value !== 'boolean') break
        const ultracode = value === 'default' ? this.inheritedUltracode(session) : value
        await query.applyFlagSettings({ ultracode })
        session.choices.ultracode = value
        session.config = buildConfig(
          session.models,
          session.choices,
          session.modes,
          session.ultracodeDefault,
          session.inheritedEffort,
          session.customEffortLevels,
        )
        return
      }
    }
    throw new AgentRequestError(
      'agent_error',
      t('agentRun.noOptionTakes', { option: optionId, value: String(value) }),
      INVALID_PARAMS,
    )
  }

  /** Flag settings, with the effective ultracode sent again: an effort change without it turns it off. */
  private async applyFlags(session: Session, settings: FlagSettings): Promise<void> {
    const ultracode =
      session.choices.ultracode === 'default'
        ? this.inheritedUltracode(session)
        : session.choices.ultracode
    await session.query!.applyFlagSettings({ ...settings, ultracode })
  }

  /** The value a default choice inherits; unknown is refused rather than taken as off. */
  private inheritedUltracode(session: Session): boolean {
    if (session.ultracodeDefault === null) {
      throw new AgentRequestError('agent_error', t('claude.ultracodeUnknown'), INVALID_PARAMS)
    }
    return session.ultracodeDefault
  }

  /**
   * Claude Code's guess at the next prompt, which comes after the turn went idle. One that comes
   * once the next turn started is about the turn before it.
   */
  private suggested(session: Session, message: PromptSuggestionMessage): void {
    if (session.options.hidden || session.turn || session.busy) return
    if (typeof message.suggestion !== 'string' || !message.suggestion.trim()) return
    const text = message.suggestion
    this.deliver({
      sessionId: session.id,
      map: () => ({ patches: [], effects: [{ kind: 'suggestion', text }] }),
    })
  }

  /** Tells the session how many jobs will wake it later, when that changed. */
  private scheduled(session: Session, jobs: number, recurring = 0, force = false): void {
    if (!force && session.jobs === jobs && session.recurringJobs === recurring) return
    session.jobs = jobs
    session.recurringJobs = recurring
    this.deliver({
      sessionId: session.id,
      map: () => ({ patches: [], effects: [{ kind: 'scheduled', jobs, recurring }] }),
    })
  }

  /** A model the user switched to in Claude Code, with `/model` or its picker, is their choice. */
  private modelSwitched(session: Session, switched: PostModelSwitchHookInput): void {
    if (switched.source !== 'command' && switched.source !== 'picker') return
    this.takeModel(session, switched.requested_model)
  }

  /** Shows the model Claude Code now runs the session with as the session's choice. */
  private takeModel(session: Session, value: string | null): void {
    const model = settingsModel(session.models, value)
    if (session.choices.model === model) return
    session.choices.model = model
    session.config = buildConfig(
      session.models,
      session.choices,
      session.modes,
      session.ultracodeDefault,
      session.inheritedEffort,
      session.customEffortLevels,
    )
    const config = session.config
    this.deliver({
      sessionId: session.id,
      map: (ctx) => ({
        patches: [
          {
            op: 'session.update',
            changes: { config: mergeConfig(ctx.thread.session.config, config) },
          },
        ],
        effects: [],
      }),
    })
  }

  /** Records a choice Claude Code made or took, such as the mode a plan's approval set. */
  private setChoice(session: Session, id: 'mode', value: string): void {
    if (session.choices[id] === value) return
    session.choices[id] = value
    if (value !== 'plan') session.buildMode = value as PermissionMode
    session.config = buildConfig(
      session.models,
      session.choices,
      session.modes,
      session.ultracodeDefault,
      session.inheritedEffort,
      session.customEffortLevels,
    )
  }

  // Permissions.

  private isAutoAllowedMcpTool(
    session: Session,
    toolName: string,
    input: Record<string, unknown>,
  ): boolean {
    if (toolName === `mcp__${SERVICE_NAME}__${GATEWAY_TOOL}`) {
      // Always unwrap call_kettu_tool even if listed in autoAllow (tiered mode): only schema
      // lookups or auto-allowed Kettu tools pass without asking; gated tools and external
      // servers behind the gateway still prompt.
      return (
        input.server == null &&
        typeof input.tool === 'string' &&
        (input.arguments == null || session.kettuAutoAllow.has(input.tool))
      )
    }
    return session.autoAllowedTools.has(toolName)
  }

  private rememberPluginChecked(session: Session, toolUseId: string): void {
    if (!toolUseId) return
    if (session.pluginCheckedTools.size >= PLUGIN_CHECKED_TOOLS_LIMIT) {
      const oldest = session.pluginCheckedTools.values().next().value
      if (oldest !== undefined) session.pluginCheckedTools.delete(oldest)
    }
    session.pluginCheckedTools.add(toolUseId)
  }

  private rememberStepApproved(session: Session, toolUseId: string): void {
    if (!toolUseId) return
    if (session.stepApprovedTools.size >= PLUGIN_CHECKED_TOOLS_LIMIT) {
      const oldest = session.stepApprovedTools.values().next().value
      if (oldest !== undefined) session.stepApprovedTools.delete(oldest)
    }
    session.stepApprovedTools.add(toolUseId)
  }

  private isOutsideStepAllowedPaths(
    session: Session,
    toolName: string,
    input: Record<string, unknown>,
  ): boolean {
    const allowedPaths = session.options.stepAllowedPaths
    if (!allowedPaths || allowedPaths.length === 0) return false
    const view = toolView(toolName, input, session.cwd)
    const platform: Platform =
      this.context.platform ??
      (process.platform === 'win32' ? 'win32' : process.platform === 'linux' ? 'linux' : 'darwin')
    return isOutsideStepAllowedPaths({
      allowedPaths,
      projectPath: session.cwd,
      toolKind: view.toolKind,
      locations: view.locations,
      platform,
    })
  }

  private async askWithSubagentWaiting(
    session: Session,
    target: SessionTarget,
    targetId: string,
    toolName: string,
    input: Record<string, unknown>,
    permission: ToolPermissionContext,
  ): Promise<PermissionResult> {
    if (targetId === session.id) {
      return this.ask(session, target, targetId, toolName, input, permission)
    }
    // A subagent waits while any of its permissions is open, as its parent's card shows.
    const open = (this.asking.get(targetId) ?? 0) + 1
    this.asking.set(targetId, open)
    if (open === 1) {
      for (const delivery of session.mapper.waiting(targetId, true)) this.deliver(delivery)
    }
    try {
      return await this.ask(session, target, targetId, toolName, input, permission)
    } finally {
      const left = (this.asking.get(targetId) ?? 1) - 1
      if (left > 0) this.asking.set(targetId, left)
      else {
        this.asking.delete(targetId)
        // Withdrawn, the subagent is being stopped rather than running on.
        if (!permission.signal.aborted) {
          for (const delivery of session.mapper.waiting(targetId, false)) this.deliver(delivery)
        }
      }
    }
  }

  /**
   * Intercepts file-mutating tool calls before Claude Code's native permission modes
   * (`bypassPermissions`, `acceptEdits`, `auto`) and allow rules so workflow `allowed_paths`
   * cannot be bypassed. In-scope writes defer (`{}`) to Claude Code's normal mode policy.
   */
  private async preToolUseStepAllowedPaths(
    session: Session,
    hookInput: PreToolUseHookInput,
    toolUseId: string | undefined,
    signal: AbortSignal,
  ): Promise<PreToolUseHookOutput> {
    const toolName = hookInput.tool_name
    const input = toolInputRecord(hookInput.tool_input)
    if (!this.isOutsideStepAllowedPaths(session, toolName, input)) return {}
    // In plan mode, Claude Code natively forbids workspace edits while writing its own plan file.
    if (session.choices.mode === 'plan') return {}

    const own = hookInput.agent_id && this.children.get(hookInput.agent_id) === session.id
    const targetId = own ? hookInput.agent_id! : session.id
    const target = this.targets.get(targetId)
    if (!target) {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason: REJECTED,
        },
      }
    }

    const effectiveToolUseId = toolUseId ?? hookInput.tool_use_id
    const result = await this.askWithSubagentWaiting(session, target, targetId, toolName, input, {
      signal,
      toolUseID: effectiveToolUseId,
      suppressAlwaysAllowRule: true,
      ...(own ? { agentID: hookInput.agent_id } : {}),
    })
    if (result.behavior === 'allow') {
      this.rememberStepApproved(session, effectiveToolUseId)
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
        },
      }
    }
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: result.message || REJECTED,
      },
    }
  }

  /**
   * Shows a tool to the plugins that may stop it before it runs. Claude Code takes the strictest
   * answer of its hooks, so what another one allowed still stops here. A question and a plan are
   * the user's to answer already.
   */
  private async showToPlugins(
    session: Session,
    hookInput: PreToolUseHookInput,
    toolUseId: string | undefined,
    signal: AbortSignal,
  ): Promise<PreToolUseHookOutput> {
    const toolName = hookInput.tool_name
    const own = hookInput.agent_id && this.children.get(hookInput.agent_id) === session.id
    const targetId = own ? hookInput.agent_id! : session.id
    const target = this.targets.get(targetId)
    if (
      !target?.beforeTool ||
      !target.hasToolPlugins?.() ||
      toolName === 'AskUserQuestion' ||
      toolName === 'ExitPlanMode' ||
      isClaudeRowlessCall(toolName)
    ) {
      return {}
    }
    const input = toolInputRecord(hookInput.tool_input)
    const id = toolUseId ?? hookInput.tool_use_id
    const ctx = previewContext(target.context())
    const mcp = mcpCallOf(toolName)
    const answer = await target
      .beforeTool(
        {
          toolCallId: id,
          toolEntryId: toolEntryId(ctx, id),
          output: session.mapper.permissionTool(
            ctx,
            { type: 'tool_use', id, name: toolName, input },
            targetId,
            { preview: true },
          ),
          options: permissionOptions(toolName, {}, session.modes),
          toolName,
          ...(input.isolation === undefined ? {} : { isolated: true as const }),
          ...(toolName === 'PowerShell' ? { shell: 'powershell' as const } : {}),
          ...(mcp?.direct
            ? { mcpTool: { server: mcp.server, tool: mcp.tool, rawInput: input } }
            : {}),
        },
        signal,
      )
      .catch(() => ({ stop: CANCELLED }))
    // Plan mode keeps its own rules: the user's yes to a plugin does not let a tool past them.
    if (!answer || ('approved' in answer && session.choices.mode === 'plan')) return {}
    if ('approved' in answer) {
      this.rememberStepApproved(session, id)
      return {
        hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
      }
    }
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: answer.stop,
      },
    }
  }

  private async preToolUse(
    session: Session,
    hookInput: PreToolUseHookInput,
    toolUseId: string | undefined,
    signal: AbortSignal,
  ): Promise<PreToolUseHookOutput> {
    const toolName = hookInput.tool_name
    const input = toolInputRecord(hookInput.tool_input)
    if (!this.isAutoAllowedMcpTool(session, toolName, input)) return {}

    const own = hookInput.agent_id && this.children.get(hookInput.agent_id) === session.id
    const targetId = own ? hookInput.agent_id! : session.id
    const target = this.targets.get(targetId)
    if (!target) return {}

    const effectiveToolUseId = toolUseId ?? hookInput.tool_use_id
    if (target.hasPermissionPlugins?.() && target.checkPermissionPlugin) {
      const ctx = previewContext(target.context())
      const output = session.mapper.permissionTool(
        ctx,
        { type: 'tool_use', id: effectiveToolUseId, name: toolName, input },
        targetId,
        { preview: true },
      )
      const entryId = toolEntryId(ctx, effectiveToolUseId)
      const options = permissionOptions(toolName, {}, session.modes)
      let denied: PermissionAnswer | null
      try {
        denied = await target.checkPermissionPlugin(
          {
            toolCallId: effectiveToolUseId,
            toolEntryId: entryId,
            output,
            options,
          },
          signal,
        )
      } catch {
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: CANCELLED,
          },
        }
      }
      if (denied !== null) {
        const picked = optionAnswer(denied)
        return {
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason:
              picked === 'cancelled' ? CANCELLED : (picked.note ?? REJECTED),
          },
        }
      }
      this.rememberPluginChecked(session, effectiveToolUseId)
    }

    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
      },
    }
  }

  private async canUseTool(
    session: Session,
    toolName: string,
    input: Record<string, unknown>,
    permission: ToolPermissionContext,
  ): Promise<PermissionResult> {
    const own = permission.agentID && this.children.get(permission.agentID) === session.id
    const targetId = own ? permission.agentID! : session.id
    const target = this.targets.get(targetId)
    if (!target) return permissionResult(null, input, permission)
    if (session.stepApprovedTools.delete(permission.toolUseID) && !permission.autoModeUnchecked) {
      if (!isClaudeRowlessCall(toolName)) {
        target.apply(
          session.mapper.toolStatus(target.context(), permission.toolUseID, 'in_progress'),
        )
      }
      return { behavior: 'allow', updatedInput: input, toolUseID: permission.toolUseID }
    }
    const blockedByStepPaths = this.isOutsideStepAllowedPaths(session, toolName, input)
    const userOnly = blockedByStepPaths || permission.autoModeUnchecked
    if (
      !userOnly &&
      (this.isAutoAllowedMcpTool(session, toolName, input) ||
        (session.choices.mode === 'bypassPermissions' &&
          toolName !== 'AskUserQuestion' &&
          toolName !== 'ExitPlanMode'))
    ) {
      const rowless = isClaudeRowlessCall(toolName)
      const needsPluginCheck =
        Boolean(target.hasPermissionPlugins?.() && target.checkPermissionPlugin) &&
        !session.pluginCheckedTools.delete(permission.toolUseID)
      if (needsPluginCheck) {
        const ctx = previewContext(target.context())
        const output = session.mapper.permissionTool(
          ctx,
          { type: 'tool_use', id: permission.toolUseID, name: toolName, input },
          targetId,
          { preview: true },
        )
        const entryId = toolEntryId(ctx, permission.toolUseID)
        const options = permissionOptions(toolName, permission, session.modes)
        let denied: PermissionAnswer | null
        try {
          denied = await target.checkPermissionPlugin!(
            {
              toolCallId: permission.toolUseID,
              toolEntryId: entryId,
              output,
              options,
              ...(toolName === 'PowerShell' ? { shell: 'powershell' as const } : {}),
            },
            permission.signal,
          )
        } catch {
          return permissionResult(null, input, permission)
        }
        if (denied !== null) {
          const picked = optionAnswer(denied)
          return permissionResult(
            picked === 'cancelled' ? null : picked.optionId,
            input,
            permission,
          )
        }
      }
      if (!rowless) {
        const output = session.mapper.permissionTool(
          target.context(),
          { type: 'tool_use', id: permission.toolUseID, name: toolName, input },
          targetId,
        )
        target.apply(output)
        target.apply(
          session.mapper.toolStatus(target.context(), permission.toolUseID, 'in_progress'),
        )
      }
      return { behavior: 'allow', updatedInput: input, toolUseID: permission.toolUseID }
    }
    return this.askWithSubagentWaiting(
      session,
      target,
      targetId,
      toolName,
      input,
      userOnly ? { ...permission, suppressAlwaysAllowRule: true } : permission,
    )
  }

  private async ask(
    session: Session,
    target: SessionTarget,
    targetId: string,
    toolName: string,
    input: Record<string, unknown>,
    permission: ToolPermissionContext,
  ): Promise<PermissionResult> {
    if (toolName === 'AskUserQuestion')
      return this.askQuestions(session, target, targetId, input, permission)
    const plan = toolName === 'ExitPlanMode'
    const options = permissionOptions(
      toolName,
      permission,
      session.modes,
      plan ? this.buildMode(session, target) : undefined,
    )
    const ctx = target.context()
    const output = session.mapper.permissionTool(
      ctx,
      { type: 'tool_use', id: permission.toolUseID, name: toolName, input },
      targetId,
    )
    const entryId = toolEntryId(ctx, permission.toolUseID)
    const mcpOrigin = mcpCallOf(toolName)
    const waitingToolId = !permission.agentID ? permission.toolUseID : null
    if (waitingToolId) session.foregroundSteer.awaitingPermission.add(waitingToolId)
    let picked: { optionId: string; note?: string } | null
    try {
      const answer = optionAnswer(
        await target.requestPermission(
          {
            toolCallId: permission.toolUseID,
            toolEntryId: entryId,
            output,
            options,
            ...(permission.autoModeUnchecked ? { mustAsk: true as const } : {}),
            ...(plan ? { plan: typeof input.plan === 'string' ? input.plan : '' } : {}),
            ...(toolName === 'PowerShell' ? { shell: 'powershell' as const } : {}),
            ...(mcpOrigin && mcpOrigin.direct
              ? { mcpTool: { server: mcpOrigin.server, tool: mcpOrigin.tool, rawInput: input } }
              : {}),
          },
          permission.signal,
        ),
      )
      picked = answer === 'cancelled' ? null : answer
    } catch {
      // Withdrawn: Claude Code no longer waits for the answer.
      return permissionResult(null, input, permission)
    } finally {
      if (waitingToolId) session.foregroundSteer.awaitingPermission.delete(waitingToolId)
    }
    const optionId = picked?.optionId ?? null
    const result = plan
      ? planResult(picked, input, permission)
      : permissionResult(optionId, input, permission)
    if (result.behavior === 'allow') {
      target.apply(session.mapper.toolStatus(target.context(), permission.toolUseID, 'in_progress'))
      const mode = optionId ? answeredMode(optionId) : null
      if (mode) this.setChoice(session, 'mode', mode)
    }
    return result
  }

  /**
   * The mode a plan's approval starts with chosen: the last one the session used before it
   * planned; for a session that started in plan mode, the one its agent's new sessions start in.
   */
  private buildMode(session: Session, target: SessionTarget): PermissionMode {
    const candidates = [session.buildMode, target.startMode(), session.openMode]
    const offered = candidates.find(
      (mode): mode is PermissionMode =>
        typeof mode === 'string' &&
        BUILD_MODES.includes(mode as PermissionMode) &&
        session.modes.includes(mode as PermissionMode),
    )
    return offered ?? 'default'
  }

  /**
   * AskUserQuestion's questions as one card, answered together; Claude Code takes the answers
   * keyed by question, and a question the user skipped has none. Something else is the user's own
   * words in the card; a client without the card's questions sends an option id instead, which
   * answers the first question alone or, for Something else, waits for the next message.
   */
  private async askQuestions(
    session: Session,
    target: SessionTarget,
    targetId: string,
    input: Record<string, unknown>,
    permission: ToolPermissionContext,
  ): Promise<PermissionResult> {
    const { toolUseID } = permission
    const questions = askedQuestions(input)
    if (!questions) return { behavior: 'deny', message: QUESTION_UNREADABLE, toolUseID }
    const block = { type: 'tool_use' as const, id: toolUseID, name: 'AskUserQuestion', input }
    const ctx = target.context()
    const output = session.mapper.permissionTool(ctx, block, targetId)
    const entryId = toolEntryId(ctx, toolUseID)
    let answer: PermissionAnswer
    try {
      answer = await target.requestPermission(
        {
          toolCallId: toolUseID,
          toolEntryId: entryId,
          output,
          options: questionOptions(questions[0]!),
          questions: pendingQuestions(questions),
        },
        permission.signal,
      )
    } catch {
      return permissionResult(null, input, permission)
    }
    if (answer === 'cancelled' || 'values' in answer)
      return permissionResult(null, input, permission)
    if ('unsupported' in answer) {
      return { behavior: 'deny', message: answer.unsupported, toolUseID }
    }
    let answers: Record<string, string>
    if ('answers' in answer) {
      answers = questionAnswers(questions, answer.answers)
      if (Object.keys(answers).length === 0) {
        return { behavior: 'deny', message: QUESTIONS_SKIPPED, toolUseID }
      }
    } else {
      const chosen = questions[0]!.options[Number(answer.optionId.replace(/^answer:/, ''))]
      if (answer.optionId === OTHER_ANSWER || !chosen) {
        return { behavior: 'deny', message: ANSWER_IN_REPLY, toolUseID }
      }
      answers = { [questions[0]!.question]: chosen.label }
    }
    target.apply(session.mapper.toolStatus(target.context(), toolUseID, 'in_progress'))
    return { behavior: 'allow', updatedInput: { ...input, answers }, toolUseID }
  }

  // MCP servers' requests.

  /**
   * An MCP server's form or page as a card, answered with the form's values or by opening the page.
   * A page the user opened stays in progress until its server reports it done.
   */
  private async elicit(
    session: Session,
    request: ElicitationRequest,
    requestId: string,
    signal: AbortSignal,
  ): Promise<ElicitationResult> {
    const target = this.targets.get(session.id)
    if (!target || session.quiet) return { action: 'decline' }
    const server = request.displayName || request.serverName
    let elicitation: PendingElicitation
    if (request.mode === 'url') {
      // Only a web page is offered; anything else could open a program on the user's computer.
      if (!request.url || !isWebUrl(request.url)) return { action: 'decline' }
      elicitation = { kind: 'url', server, message: request.message, url: request.url }
    } else {
      const fields = formFields(request.requestedSchema ?? {})
      if (!fields) {
        this.context.hooks.ignored(session.id, `a form from ${server} that Kettu cannot show`)
        return { action: 'decline' }
      }
      elicitation = { kind: 'form', server, message: request.message, fields }
    }
    const ctx = target.context()
    const entryId = ctx.nextId()
    const entry: ToolEntry = {
      kind: 'tool',
      id: entryId,
      title:
        request.title ||
        t(elicitation.kind === 'url' ? 'elicitation.urlTitle' : 'elicitation.formTitle', {
          server,
        }),
      toolKind: 'other',
      status: 'pending',
      content: request.message ? [{ type: 'markdown', markdown: request.message }] : [],
      locations: [],
      permission: null,
      permissionResult: null,
      elicitation: {
        server,
        kind: elicitation.kind,
        ...(elicitation.kind === 'url' ? { url: elicitation.url } : {}),
      },
    }
    const options =
      elicitation.kind === 'url'
        ? [
            { id: 'accept', name: t('elicitation.open'), kind: 'allow_once' as const },
            { id: 'decline', name: t('elicitation.decline'), kind: 'reject_once' as const },
          ]
        : [
            { id: 'accept', name: t('elicitation.submit'), kind: 'allow_once' as const },
            { id: 'decline', name: t('elicitation.decline'), kind: 'reject_once' as const },
          ]
    let result: ElicitationResult
    try {
      const answer = await target.requestPermission(
        {
          toolCallId: `elicitation:${requestId}`,
          toolEntryId: entryId,
          output: { patches: [{ op: 'entry.add', entry }], effects: [] },
          options,
          elicitation,
        },
        signal,
      )
      if (answer === 'cancelled' || 'answers' in answer || 'unsupported' in answer) {
        result = { action: 'cancel' }
      } else if ('values' in answer) result = { action: 'accept', content: answer.values }
      else result = { action: answer.optionId === 'accept' ? 'accept' : 'decline' }
    } catch {
      // Withdrawn: the SDK no longer waits for the answer.
      return { action: 'cancel' }
    }
    let status: ToolEntry['status'] = result.action === 'cancel' ? 'cancelled' : 'completed'
    if (result.action === 'accept' && elicitation.kind === 'url' && request.elicitationId) {
      status = 'in_progress'
      this.openPages.set(request.elicitationId, { targetId: session.id, entryId })
      if (this.openPages.size > OPEN_PAGES) {
        this.openPages.delete(this.openPages.keys().next().value!)
      }
    }
    this.setStatus(target, entryId, status)
    return result
  }

  private pageDone(message: ElicitationCompleteMessage): void {
    const page = this.openPages.get(message.elicitation_id)
    if (!page) return
    this.openPages.delete(message.elicitation_id)
    const target = this.targets.get(page.targetId)
    if (target) this.setStatus(target, page.entryId, 'completed')
  }

  private setStatus(target: SessionTarget, entryId: string, status: ToolEntry['status']): void {
    const entry = target.context().thread.byId[entryId]
    if (entry?.kind !== 'tool' || entry.status === status) return
    target.apply({
      patches: [{ op: 'entry.update', id: entryId, changes: { status } }],
      effects: [],
    })
  }

  // Reports.

  /** The plan limits, and the account with them, which Settings reads together. */
  async readLimits(options?: { fresh?: boolean }): Promise<PlanLimit[]> {
    // Reported again even when unchanged, since the reader may have forgotten it.
    this.account = null
    const open = options?.fresh ? undefined : this.limitsSessions.pick(this.sessions.values())
    let temporary: Session | null = null
    if (!open) {
      try {
        temporary = await this.temporary(os.tmpdir(), { hidden: 'limits' })
      } catch (error) {
        // The query can fail while the CLI already knows the sign-in. Ask it before giving up.
        this.context.hooks.log(
          'warn',
          `Claude Code's plan limits could not be read: ${errorText(error)}`,
        )
        const account = await this.authStatus()
        if (account) this.report(account)
        return []
      }
    }
    const query = open?.query ?? temporary?.query
    try {
      const account = query ? await this.readAccount(query) : null
      if (account && account.kind !== 'account') return []
      if (!query?.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET) return []
      const answer = await query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({
        skipBehaviors: true,
      })
      return this.limitsSessions.tagLimits(open, mapUsageLimits(answer, Date.now()))
    } catch (error) {
      this.context.hooks.log(
        'warn',
        `Claude Code's plan limits could not be read: ${errorText(error)}`,
      )
      return []
    } finally {
      if (temporary) await this.closeSession(temporary.id)
    }
  }

  /** The account a query runs under; Claude Code's own status tells when it is signed out. */
  private async readAccount(query: Query): Promise<AgentAccount | null> {
    const settings = await readClaudeSettingsDir(this.configFolder())
    const configured = configuredClaudeAccount(this.env, settings, process.platform)
    if (configured) {
      this.report(configured)
      return configured
    }
    let info: AccountInfo | undefined
    try {
      info = await query.accountInfo()
    } catch (error) {
      this.context.hooks.log('warn', `Claude Code's account could not be read: ${errorText(error)}`)
    }
    const account = mapAccount(info) ?? (await this.authStatus(settings))
    if (account) this.report(account)
    return account
  }

  private async authStatus(
    preloadedSettings?: Record<string, unknown>,
  ): Promise<AgentAccount | null> {
    const env = this.env
    const settings = preloadedSettings ?? (await readClaudeSettingsDir(this.configFolder()))
    const configured = configuredClaudeAccount(env, settings, process.platform)
    if (configured) return configured
    if (!this.cli) return null
    const child = this.context.spawn({
      command: this.cli,
      args: ['auth', 'status', '--json'],
      env,
      signal: AbortSignal.timeout(AUTH_STATUS_MS),
    })
    let stdout = ''
    child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString()))
    child.stderr?.resume()
    try {
      // Signed out, it exits with 1 and still writes its status.
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject)
        child.once('close', () => resolve())
      })
    } catch (error) {
      this.context.hooks.log('warn', `claude auth status failed: ${errorText(error)}`)
      return null
    }
    return mapAuthStatus(stdout, {
      authToken: hasClaudeAuthToken(env, settings, process.platform),
      customBaseUrl: hasCustomClaudeBaseUrl(env, settings, process.platform),
    })
  }

  private resolveWindow(
    session: Session,
    model: string,
    main: boolean,
    contextReported: number | null = null,
  ): ResolvedContextWindow {
    const effective = main ? (mainModelWithSuffix(session, model) ?? model) : model
    const key = effective.toLowerCase()
    // Claude Code clamps either `rawMaxTokens` or `modelUsage[model].contextWindow` to the
    // auto-compact window, depending on its version, so the widest report is the model's own.
    const known = Math.max(
      ownWindow(session.totals, effective) ?? 0,
      session.rawWindows.get(key) ?? 0,
      contextReported ?? 0,
    )
    const clamped = known > 0 && known === autoCompactWindow(session.compact, effective)
    const reported = clamped
      ? Math.max(known, this.modelWindows.get(modelWindowKey(session, effective)) ?? 0)
      : known
    return resolveContextWindow(session.compact, effective, reported > 0 ? reported : null)
  }

  async readContext(
    sessionId: string,
    cwd: string,
    options: SessionOptions,
  ): Promise<ContextBreakdown> {
    const open = this.sessions.get(sessionId)
    const live = open?.query && !open.stale ? open : null
    const temporary = live
      ? null
      : await this.temporary(cwd, { ...options, hidden: 'context' }, sessionId)
    const active = (live ?? temporary)!
    const query = active.query!
    try {
      if (temporary) await this.serversConnected(query)
      const answer = await query.getContextUsage({ detail: 'summary' })
      const observedModel = answer.model ?? active.model
      const effectiveModel = mainModelWithSuffix(active, observedModel)
      const raw =
        typeof answer.rawMaxTokens === 'number' &&
        Number.isFinite(answer.rawMaxTokens) &&
        answer.rawMaxTokens > 0
          ? answer.rawMaxTokens
          : null
      if (live && effectiveModel && raw !== null) {
        const key = effectiveModel.toLowerCase()
        const prev = live.rawWindows.get(key)
        if (prev === undefined || raw > prev) live.rawWindows.set(key, raw)
      }
      const reported =
        raw ??
        (typeof answer.maxTokens === 'number' &&
        Number.isFinite(answer.maxTokens) &&
        answer.maxTokens > 0
          ? answer.maxTokens
          : null)
      const resolved: ResolvedContextWindow = effectiveModel
        ? this.resolveWindow(active, effectiveModel, true, reported)
        : { size: active.compact.maxContext ?? reported, autoCompactWindow: null }
      return mapContextUsage(answer, Date.now(), { cwd, home: os.homedir() }, resolved)
    } finally {
      if (temporary) await this.closeSession(temporary.id)
    }
  }

  /**
   * Waits, up to a bound, for a query just opened to connect its MCP servers: Claude Code connects
   * them after it starts, and its context breakdown leaves out the tools of those still connecting.
   */
  private async serversConnected(query: Query): Promise<void> {
    const deadline = Date.now() + MCP_CONNECT_MS
    while (Date.now() < deadline) {
      try {
        const servers = await query.mcpServerStatus()
        if (!servers.some((server) => server.status === 'pending')) return
      } catch (error) {
        this.context.hooks.log(
          'warn',
          `Claude Code's MCP servers could not be read: ${errorText(error)}`,
        )
        return
      }
      await sleep(MCP_POLL_MS)
    }
    this.context.hooks.log(
      'warn',
      `Claude Code's MCP servers were still connecting after ${MCP_CONNECT_MS} ms; the context leaves their tools out`,
    )
  }

  /** A query opened only to read from, which keeps no history: of `from`, when it is given. */
  private temporary(cwd: string, options: SessionOptions, from?: string): Promise<Session> {
    const id = randomUUID()
    this.unregistered.add(id)
    return this.open(id, cwd, options, {
      resume: from !== undefined,
      quiet: true,
      ...(from ? { from } : {}),
    })
  }
}

/**
 * Resolves the main thread's effective model id, preserving a `[1m]` suffix from the selected
 * model choice when the API's response echoes only the bare canonical model id.
 */
function mainModelWithSuffix(session: Session, observed: string | null): string | null {
  const choice =
    session.choices.model !== DEFAULT_MODEL
      ? (modelInfo(session.models, session.choices.model)?.resolvedModel ?? session.choices.model)
      : (modelInfo(session.models, DEFAULT_MODEL)?.resolvedModel ?? null)
  if (!observed) return choice
  if (
    !hasOneMillionContextSuffix(observed) &&
    choice &&
    hasOneMillionContextSuffix(choice) &&
    contextModelKey(choice) === contextModelKey(observed)
  ) {
    return choice
  }
  return observed
}

/** Hashed, since two providers can share an address and differ only in their credentials. */
function providerKey(read: (name: string) => string | null): string {
  const parts = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'].map(read)
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function modelWindowKey(session: Session, model: string): string {
  return `${session.provider}:${model.toLowerCase()}`
}

function positiveContextWindow(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null
}

/** The window Claude Code reported for a model of the session's, under any spelling of it. */
function ownWindow(totals: Record<string, ModelUsage> | undefined, model: string): number | null {
  if (!totals) return null
  const exact = positiveContextWindow(totals[model]?.contextWindow)
  if (exact !== null) return exact
  const lower = model.toLowerCase()
  const canonical = contextModelKey(model)
  const wanted1m = hasOneMillionContextSuffix(model)
  let suffixMatch: number | null = null
  let canonicalFallback: number | null = null
  for (const [key, usage] of Object.entries(totals)) {
    const size = positiveContextWindow(usage.contextWindow)
    if (size === null) continue
    if (key.toLowerCase() === lower) return size
    if (contextModelKey(key) !== canonical) continue
    if (hasOneMillionContextSuffix(key) === wanted1m && suffixMatch === null) suffixMatch = size
    else if (canonicalFallback === null) canonicalFallback = size
  }
  return suffixMatch ?? canonicalFallback
}

/** The session's cost so far and its context window, after a result. */
function usageOutput(
  ctx: MapperContext,
  cost: number | null | undefined,
  window: ResolvedContextWindow | null,
): MapperOutput {
  const previous = ctx.thread.session.usage
  const size = window?.size ?? previous?.size ?? 0
  const rawCompact =
    window !== null ? window.autoCompactWindow : (previous?.autoCompactWindow ?? null)
  const autoCompactWindow =
    rawCompact !== null && rawCompact > 0 && rawCompact < size ? rawCompact : undefined
  const old = cost === null ? null : (previous?.cost ?? null)
  return {
    patches: [
      {
        op: 'session.update',
        changes: {
          usage: {
            used: previous?.used ?? 0,
            size,
            ...(autoCompactWindow !== undefined ? { autoCompactWindow } : {}),
            cost: cost != null && Number.isFinite(cost) ? { amount: cost, currency: 'USD' } : old,
            tokens: previous?.tokens ?? null,
            ...(previous?.cache ? { cache: previous.cache } : {}),
            ...(previous?.pending ? { pending: true } : {}),
          },
        },
      },
    ],
    effects: [],
  }
}
