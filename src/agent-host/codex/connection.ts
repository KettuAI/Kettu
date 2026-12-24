// One connection to `codex app-server`, which serves every Codex session of the agent. A Kettu
// session is a Codex thread under the thread's own id; its settings live here and go with each
// turn, since app-server keeps none between them that Kettu could read back.

import type { AgentAccount, PlanLimit } from '@shared/agent-host'
import { providerModelEffortLevels } from '@shared/agent-providers'
import type { ContextEstimates } from '@shared/context'
import type { Platform } from '@shared/platform'
import type { ConfigOption, PermissionOption, SideChatStep, TokenTotals } from '@shared/thread'
import {
  programFailure,
  runProgram,
  type ProgramOptions,
  type ProgramRun,
} from '../adapter-install'
import type { LaunchSpec } from '../catalog'
import {
  AgentRequestError,
  optionAnswer,
  RewindPointMissingError,
  type AgentConnection,
  type AgentInit,
  type AuthMethodInfo,
  type CollectedTurn,
  type CollectOptions,
  type ConnectionHooks,
  type ForkPoint,
  type HistoryMessage,
  type ListedSession,
  type McpServer,
  type OpenedSession,
  type PermissionAnswer,
  type PromptBlock,
  type PromptOptions,
  type PromptResult,
  type RewindPoint,
  type RewoundSession,
  type SampleNextMessageResult,
  type SessionOptions,
  type SessionSetup,
  type SessionTarget,
  type SideAnswer,
  type SideAnswerEvents,
  type SideQuestion,
  type SideTurnSteerHandle,
} from '../connection'
import type { AgentTransport } from '../driver'
import type { Env } from '../find-command'
import { t } from '../i18n'
import {
  stripSuggestionMarker,
  SuggestionMarkerStripper,
  type MarkerOutcome,
  type MarkerSuggestStatus,
} from '../next-message-marker'
import { planMarkdown } from '../plan-revision'
import {
  findToolEntryId,
  isEntryOccupied,
  mergeConfig,
  type MapperEffect,
  type MapperOutput,
} from '../session-updates'
import { forkPrompt, sidePromptBlocks } from '../side-chat'
import { readCodexAccountId } from '../vendor-usage/codex'
import { projectRoots } from '../project-settings'
import { paced, ReplayGate, type PaceOptions } from '../replay-pace'
import {
  chatGptPlanLabel,
  mapAccount,
  mapRateLimitsResponse,
  mapRateLimitsSnapshot,
  planName,
  rateLimitsPlanType,
} from './account'
import { ActiveThreads } from './active-threads'
import { isAsyncQuestion, type AsyncQuestionItem } from './async-questions'
import {
  asyncQuestionApproval,
  commandApproval,
  elicitationApproval,
  fileChangeApproval,
  isMcpToolCallApproval,
  permissionsApproval,
  refusal,
  userInputApproval,
  type Approval,
} from './approvals'
import {
  commandList,
  parseCommand,
  parseFastArg,
  skillsMessage,
  statusMessage,
  usageMessage,
  type ParsedCommand,
} from './commands'
import {
  applyOption,
  buildConfig,
  buildModelLevels,
  buildModelSpeeds,
  clampCodexMode,
  codexModeForWorkflowPermission,
  COLLABORATION_ID,
  ConfigValueError,
  DEFAULT_MODE,
  effortFor,
  fastTier,
  findModel,
  initialServiceTier,
  isStandardTier,
  MODE_ID,
  MODEL_ID,
  modeFromCodexConfig,
  modeFromPolicy,
  modeOf,
  resolveServiceTier,
  sandboxPolicyFor,
  sandboxPolicyWithAdditionalDirs,
  SERVICE_TIER_ID,
  serviceTierParam,
  sideQuestionSettings,
  STANDARD_SERVICE_TIER,
  suggestionSettings,
  ultrafastTier,
  type ModeId,
  type Settings,
} from './config'
import { estimateMcpServers, estimateSkills } from './context'
import { CodexRolloutContextTracker, resolveCodexActiveContextTokens } from './context-usage'
import {
  configWarningDedupeKey,
  isMissingModelMetadataWarningMessage,
  isOmittedServiceTierWarningMessage,
  parseConfigWarningNotification,
} from './config-warning'
import { readCodexGeneratedImage } from './generated-image'
import {
  childThreads,
  childTurnEffect,
  isReservedCodexTitle,
  normalizeSubagentTitle,
  isSignInError,
  streamRetryEffect,
  turnErrorStatus,
  ThreadMapper,
} from './mapper'
import {
  errorDetail,
  inlineCode,
  McpStartup,
  mcpStatusMessage,
  reconnectMessage,
  type StartupResult,
} from './mcp-status'
import type {
  ApprovalsReviewer,
  AskForApproval,
  CollaborationMode,
  ConfigReadResponse,
  ConfigWarningNotification,
  GetAccountRateLimitsResponse,
  GetAccountResponse,
  InitializeResponse,
  JsonValue,
  ListMcpServerStatusResponse,
  McpServerStartupNotification,
  McpServerStatus,
  Model,
  ModelListResponse,
  PlanType,
  RateLimitSnapshot,
  RequestId,
  ReviewStartResponse,
  ReviewTarget,
  SandboxMode,
  SandboxPolicy,
  SkillMetadata,
  SkillsListResponse,
  Thread,
  ThreadGoalSetResponse,
  ThreadItem,
  ThreadItemsListResponse,
  ThreadListResponse,
  ThreadReadResponse,
  ThreadResponse,
  ThreadRevertResponse,
  ThreadSettings,
  ThreadStatus,
  ThreadTokenUsage,
  ThreadTurnsListResponse,
  TokenUsageBreakdown,
  Turn,
  TurnError,
  UserInput,
} from './protocol'
import { neutralCodexCwd } from './neutral-cwd'
import { readCodexDefaultMode } from './originator'
import { codexContextWindows, type CodexContextWindows, type ThreadWindow } from './context-windows'
import { messageStream, methodNotFound, RpcClosed, RpcError, RpcPeer } from './rpc'
import {
  shouldWrapSubagentNotification,
  unwrapSubagentNotification,
  wrapSubagentNotification,
} from './subagent-notification'
import { firstUserItemText, listedTitle, subagentParentId, subagentTitle } from './thread-titles'

/** What the driver knows of the launch, for the sign-in and sign-out Codex runs in a terminal. */
export interface CodexLaunch {
  spec: LaunchSpec
  env: Env
  platform: Platform
  /** Runs `codex logout`; tests pass their own. */
  run?(options: ProgramOptions): Promise<ProgramRun>
}

const RESOURCE_NOT_FOUND = -32002
const INVALID_REQUEST = -32600
const METHOD_NOT_FOUND = -32601
const INVALID_PARAMS = -32602

// Updates for a thread nobody registered yet wait here, as ACP's do.
const PENDING_THREADS = 32
const PENDING_UPDATES = 2_000
const PENDING_TTL_MS = 60_000
const CLOSED_THREADS = 256
const KNOWN_CHILDREN = 1_000
const RECENT_CONFIG_WARNINGS = 64
const STARTUP_CONFIG_WARNINGS = 16

// Codex starts the turn of a goal set on an idle thread by itself, right after the goal.
const GOAL_TURN_GRACE_MS = 1_000
const GOAL_MAX_LENGTH = 4_000
/** What codex-acp sent, as a turn of its own, for a goal Codex started no turn for. */
const GOAL_CONTINUATION = 'Continue working toward the active goal.'
/** What Codex's own client sends when the user chooses to implement a proposed plan. */
const IMPLEMENT_PLAN = 'Implement the plan.'
const PLAN_OPTION = { implement: 'implement', keepPlanning: 'keep_planning' } as const
const MCP_STARTUP_TIMEOUT_MS = 30_000
// A thread opened after this long reads the models again, in the background.
const MODELS_REREAD_MS = 60_000

/** The kinds of thread `thread/list` names, as codex-acp listed them; subagents are left out. */
const LISTED_SOURCES = ['cli', 'vscode', 'exec', 'appServer', 'unknown']

// Notifications that add to a thread or its turns.
const CONVERSATION = /^(?:turn\/|item\/|error$)/

// Notifications that change nothing Kettu shows.
const QUIET = new Set([
  'turn/started',
  'turn/completed',
  'turn/diff/updated',
  'thread/status/changed',
  'thread/settings/updated',
  'thread/readState/changed',
  'thread/closed',
  'thread/archived',
  'thread/unarchived',
  'thread/deleted',
  'thread/compacted',
  'thread/goal/updated',
  'thread/goal/cleared',
  'item/fileChange/outputDelta',
  'item/mcpToolCall/progress',
  'item/commandExecution/terminalInteraction',
  'remoteControl/status/changed',
  'turn/moderationMetadata',
])

// Opted out of at `initialize`, so they never cross the pipe.
const OPTED_OUT = ['turn/moderationMetadata']

const NOT_FOUND = /no rollout found|thread not loaded|thread not found|unknown thread/i
// Another process on the same Codex home holds the thread's writer lock: the Codex app, a CLI or
// an editor that has it loaded, which app-server keeps for a minute after its last client leaves.
const HELD_ELSEWHERE = /already has an active writer|writer lock/i
// A thread Kettu let go of a moment ago and app-server still unloads, until `thread/closed`.
const CLOSING = /is closing; retry/i
const CLOSING_WAIT_MS = 10_000
// `thread/closed` can come before the refusal, so it is not waited for alone.
const CLOSING_RETRY_MS = 200
const ALREADY_ARCHIVED = /already archived/i
const NOT_ARCHIVED = /not archived|already unarchived/i
const THREAD_ARCHIVED =
  /(?:\b(?:session|thread)\b[^.\n]{0,128}\bis\s+(?:already\s+)?archived\b|\bcannot\s+resume\s+(?:an?\s+)?archived\s+(?:session|thread)\b)/i
const UNSUPPORTED_RPC_METHOD =
  /\bmethod not found\b|\bunknown method\b|\bunhandled method\b|\bnot supported(?:\s+yet)?\b|\bunsupported\b|\bnot implemented\b/i
const INVALID_TURN_REF =
  /\b(?:before_?turn_?id|turn(?:_?id)?)\b.{0,48}\b(?:not found|unknown|invalid|missing|does not exist|no longer exists|not in thread|cannot be found|not belong)\b|\b(?:unknown|invalid|missing|no such|cannot find|could not find)\s+(?:before_?turn_?id|turn(?:_?id)?)\b/i
const SCHEMA_MISMATCH_FIELD = /\b(?:unknown|unexpected|missing) field\b/i

function isUnsupportedRpcError(error: unknown): boolean {
  return (
    error instanceof AgentRequestError &&
    error.kind === 'agent_error' &&
    (error.code === METHOD_NOT_FOUND || UNSUPPORTED_RPC_METHOD.test(error.message))
  )
}

function isArchivedThreadError(error: unknown): boolean {
  return (
    error instanceof AgentRequestError &&
    error.kind === 'agent_error' &&
    !NOT_ARCHIVED.test(error.message) &&
    THREAD_ARCHIVED.test(error.message)
  )
}

function isInvalidTurnRefError(error: unknown, ref: string): boolean {
  if (!(error instanceof AgentRequestError) || error.kind !== 'agent_error') return false
  if (isUnsupportedRpcError(error)) return false
  if (NOT_FOUND.test(error.message)) return false
  if (HELD_ELSEWHERE.test(error.message) || error.message === t('codex.heldElsewhere')) return false
  if (INVALID_TURN_REF.test(error.message)) return true
  if (error.code === INVALID_PARAMS && !SCHEMA_MISMATCH_FIELD.test(error.message)) return true
  if (error.code === RESOURCE_NOT_FOUND) return true
  return (
    ref !== '' &&
    error.message.includes(ref) &&
    /\b(?:not found|unknown|invalid|missing|does not exist|no such)\b/i.test(error.message)
  )
}

function totals(usage: TokenUsageBreakdown): TokenTotals {
  return {
    total: usage.totalTokens,
    // Codex counts the cached and cache-written input in its input; Kettu counts them apart.
    input: Math.max(0, usage.inputTokens - usage.cachedInputTokens - usage.cacheWriteInputTokens),
    output: usage.outputTokens,
    thought: usage.reasoningOutputTokens,
    cacheRead: usage.cachedInputTokens,
    cacheWrite: usage.cacheWriteInputTokens,
  }
}

function addUsage(sum: TokenUsageBreakdown | null, next: TokenUsageBreakdown): TokenUsageBreakdown {
  if (!sum) return { ...next }
  return {
    totalTokens: sum.totalTokens + next.totalTokens,
    inputTokens: sum.inputTokens + next.inputTokens,
    cachedInputTokens: sum.cachedInputTokens + next.cachedInputTokens,
    cacheWriteInputTokens: sum.cacheWriteInputTokens + next.cacheWriteInputTokens,
    outputTokens: sum.outputTokens + next.outputTokens,
    reasoningOutputTokens: sum.reasoningOutputTokens + next.reasoningOutputTokens,
  }
}

function sameUsage(a: TokenUsageBreakdown, b: TokenUsageBreakdown): boolean {
  return (
    a.totalTokens === b.totalTokens &&
    a.inputTokens === b.inputTokens &&
    a.cachedInputTokens === b.cachedInputTokens &&
    a.cacheWriteInputTokens === b.cacheWriteInputTokens &&
    a.outputTokens === b.outputTokens &&
    a.reasoningOutputTokens === b.reasoningOutputTokens
  )
}

/** `[@name](uri)`, as codex-acp sent a file link, which a replay reads back as an attachment. */
function fileLink(name: string | null, uri: string): string {
  if (name) return `[@${name}](${uri})`
  if (uri.startsWith('file://')) {
    const file = uri.replace('file://', '')
    return `[@${file.split('/').pop() ?? file}](${uri})`
  }
  return uri
}

/** Kettu's prompt blocks as Codex's input, in the forms codex-acp sent them. */
/** Earlier messages as the Responses API items `thread/inject_items` appends to the history. */
export function historyItems(messages: readonly HistoryMessage[]): JsonValue[] {
  return messages.map((message) => ({
    type: 'message',
    role: message.role,
    content: [{ type: message.role === 'user' ? 'input_text' : 'output_text', text: message.text }],
  }))
}

export function userInputs(prompt: readonly PromptBlock[], options?: PromptOptions): UserInput[] {
  const inputs = prompt.map((block): UserInput => {
    switch (block.type) {
      case 'text':
        return { type: 'text', text: block.text, text_elements: [] }
      case 'image':
        return { type: 'image', url: `data:${block.mimeType};base64,${block.data}` }
      case 'resource_link':
        return { type: 'text', text: fileLink(block.name, block.uri), text_elements: [] }
      case 'audio':
        return {
          type: 'text',
          text: block.uri ? fileLink(null, block.uri) : block.mimeType,
          text_elements: [],
        }
      case 'resource': {
        const { uri } = block.resource
        return {
          type: 'text',
          text:
            'text' in block.resource
              ? `${fileLink(null, uri)}\n<context ref="${uri}">\n${block.resource.text}\n</context>`
              : fileLink(null, uri),
          text_elements: [],
        }
      }
    }
  })
  if (!shouldWrapSubagentNotification(options)) return inputs
  return inputs.map((input) =>
    input.type === 'text' && input.text !== ''
      ? { ...input, text: wrapSubagentNotification(input.text) }
      : input,
  )
}

function sandboxMode(policy: SandboxPolicy): SandboxMode {
  if (policy.type === 'readOnly') return 'read-only'
  if (policy.type === 'dangerFullAccess') return 'danger-full-access'
  return 'workspace-write'
}

/** Codex bundled computer-use plugins disabled whenever Kettu disables native computer use. */
const CODEX_BUNDLED_COMPUTER_USE_PLUGINS = [
  'unified-computer-use@openai-bundled',
  'computer-use@openai-bundled',
] as const

const CODEX_COMPUTER_USE_PLUGIN_RE = /(?:^|[-_/@])computer[-_]?use(?:$|[-_/@])|cua_repl/i
const CODEX_COMPUTER_USE_MCP_SERVERS = ['cua_repl', 'cua'] as const

type McpServerTransport = { command: string } | { url: string }

interface ConfiguredMcpServers {
  /** Every `mcp_servers` key present in the layers Codex will load for this thread. */
  names: ReadonlySet<string>
  /** Subset of `names` that are enabled (not explicitly `enabled: false`) in those layers. */
  enabled: ReadonlySet<string>
  /** Minimal transport (`command` or `url`) from active layers, preserved on disabled overrides. */
  transports: ReadonlyMap<string, McpServerTransport>
  /** Configured plugin ids in active layers matching Codex's computer-use / CUA plugins. */
  computerUsePlugins: ReadonlySet<string>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function mcpServerTable(value: unknown): Record<string, unknown> {
  if (!isRecord(value) || !isRecord(value.mcp_servers)) return {}
  return value.mcp_servers
}

function pluginTable(value: unknown): Record<string, unknown> {
  if (!isRecord(value) || !isRecord(value.plugins)) return {}
  return value.plugins
}

function mcpServerTransport(value: unknown): McpServerTransport | null {
  if (!isRecord(value)) return null
  const command =
    typeof value.command === 'string' && value.command.trim() !== '' ? value.command : null
  const url = typeof value.url === 'string' && value.url.trim() !== '' ? value.url : null
  if (command && url) return null
  if (command) return { command }
  if (url) return { url }
  return null
}

/**
 * Extracts the `mcp_servers` keys Codex will load for a thread from `config/read`: all non-project
 * layers (user, system, MDM, CLI) always apply, while `project` layers apply only when the thread
 * trusts the folder. Includes disabled entries because Codex still deep-merges overrides into them.
 */
function extractConfiguredMcp(
  response: ConfigReadResponse,
  projectTrusted: boolean,
): ConfiguredMcpServers {
  const names = new Set<string>()
  const enabledState = new Map<string, boolean>()
  const transports = new Map<string, McpServerTransport>()
  const computerUsePlugins = new Set<string>()
  const effective = mcpServerTable(response.config)
  const effectivePlugins = pluginTable(response.config)
  if (Array.isArray(response.layers) && response.layers.length > 0) {
    const allLayerNames = new Set<string>()
    const allLayerPlugins = new Set<string>()
    // Layers are returned highest precedence first; walk lowest-to-highest so overrides win.
    for (const layer of [...response.layers].reverse()) {
      const table = mcpServerTable(layer.config)
      const plugins = pluginTable(layer.config)
      const active = projectTrusted || layer.name?.type !== 'project'
      for (const [name, raw] of Object.entries(table)) {
        allLayerNames.add(name)
        if (!active) continue
        names.add(name)
        if (isRecord(raw) && typeof raw.enabled === 'boolean') {
          enabledState.set(name, raw.enabled)
        } else if (!enabledState.has(name)) {
          enabledState.set(name, true)
        }
        const transport = mcpServerTransport(raw)
        if (transport) transports.set(name, transport)
      }
      for (const pluginId of Object.keys(plugins)) {
        allLayerPlugins.add(pluginId)
        if (!active) continue
        if (CODEX_COMPUTER_USE_PLUGIN_RE.test(pluginId)) computerUsePlugins.add(pluginId)
      }
    }
    // Include keys from `config.mcp_servers` that did not originate from any reported layer.
    for (const [name, raw] of Object.entries(effective)) {
      if (allLayerNames.has(name)) continue
      names.add(name)
      enabledState.set(name, !(isRecord(raw) && raw.enabled === false))
      const transport = mcpServerTransport(raw)
      if (transport) transports.set(name, transport)
    }
    for (const pluginId of Object.keys(effectivePlugins)) {
      if (allLayerPlugins.has(pluginId)) continue
      if (CODEX_COMPUTER_USE_PLUGIN_RE.test(pluginId)) computerUsePlugins.add(pluginId)
    }
  } else {
    for (const [name, raw] of Object.entries(effective)) {
      names.add(name)
      enabledState.set(name, !(isRecord(raw) && raw.enabled === false))
      const transport = mcpServerTransport(raw)
      if (transport) transports.set(name, transport)
    }
    for (const pluginId of Object.keys(effectivePlugins)) {
      if (CODEX_COMPUTER_USE_PLUGIN_RE.test(pluginId)) computerUsePlugins.add(pluginId)
    }
  }
  const enabled = new Set([...names].filter((name) => enabledState.get(name) !== false))
  return { names, enabled, transports, computerUsePlugins }
}

/**
 * Extracts the effective `service_tier` from `config/read`, honoring `projectTrusted` so
 * untrusted project layers cannot override the user's configured tier.
 */
function extractConfiguredServiceTier(
  response: ConfigReadResponse,
  projectTrusted: boolean,
): string | null {
  const readTier = (value: unknown): string | null => {
    if (!isRecord(value)) return null
    const raw = typeof value.service_tier === 'string' ? value.service_tier : value.serviceTier
    if (typeof raw !== 'string') return null
    const trimmed = raw.trim()
    return trimmed === '' ? null : trimmed
  }
  if (Array.isArray(response.layers) && response.layers.length > 0) {
    let tier: string | null = null
    let ignoredProjectTier = false
    for (const layer of [...response.layers].reverse()) {
      const layerTier = readTier(layer.config)
      if (layerTier === null) continue
      const active = projectTrusted || layer.name?.type !== 'project'
      if (!active) {
        ignoredProjectTier = true
        continue
      }
      tier = layerTier
    }
    if (tier !== null || ignoredProjectTier) return tier
  }
  return readTier(response.config)
}

/**
 * Extracts effective permission keys (`sandbox_mode`, `approval_policy`, `approvals_reviewer`)
 * from `config/read`, honoring `projectTrusted` so untrusted project layers can never escalate
 * the resolved mode.
 */
function extractConfiguredPermissionConfig(
  response: ConfigReadResponse,
  projectTrusted: boolean,
): Record<string, unknown> {
  const readKey = (
    value: unknown,
    snake: string,
    camel: string,
  ): { present: boolean; value: unknown } => {
    if (!isRecord(value)) return { present: false, value: undefined }
    const raw =
      value[snake] !== undefined && value[snake] !== null
        ? value[snake]
        : value[camel] !== undefined && value[camel] !== null
          ? value[camel]
          : undefined
    return raw === undefined ? { present: false, value: undefined } : { present: true, value: raw }
  }
  const fields: ReadonlyArray<readonly [string, string]> = [
    ['sandbox_mode', 'sandboxMode'],
    ['approval_policy', 'approvalPolicy'],
    ['approvals_reviewer', 'approvalsReviewer'],
  ]
  const resolved: Record<string, unknown> = {}
  if (Array.isArray(response.layers) && response.layers.length > 0) {
    for (const [snake, camel] of fields) {
      let current: unknown = undefined
      let hasCurrent = false
      let ignoredProject = false
      for (const layer of [...response.layers].reverse()) {
        const entry = readKey(layer.config, snake, camel)
        if (!entry.present) continue
        const active = projectTrusted || layer.name?.type !== 'project'
        if (!active) {
          ignoredProject = true
          continue
        }
        current = entry.value
        hasCurrent = true
      }
      if (hasCurrent) {
        resolved[snake] = current
      } else if (!ignoredProject) {
        const fallback = readKey(response.config, snake, camel)
        if (fallback.present) resolved[snake] = fallback.value
      }
    }
    return resolved
  }
  for (const [snake, camel] of fields) {
    const entry = readKey(response.config, snake, camel)
    if (entry.present) resolved[snake] = entry.value
  }
  return resolved
}

/**
 * Per-session config Codex takes at start: the folder trusted only once the user let its own
 * `.codex` settings apply, and otherwise untrusted, which loads none of them and keeps app-server
 * from writing the folder as trusted into the user's own `config.toml`; Kettu's MCP, with the
 * folder's own servers off, since Kettu runs those the user let start; the question tool in
 * Default mode for interactive user sessions (including manually created sub-sessions; turned off
 * via `disableDefaultModeRequestUserInput` on delegated child sessions and automated runs so they
 * report blockers back to their parent instead of emitting dangling async question cards); `mcp_tool_list_changed` so
 * Codex refreshes MCP tools mid-session after `notifications/tools/list_changed`; and with Kettu's
 * memory Codex's own off, so it neither reads its memories nor makes them from it.
 */
interface BuiltSessionConfig {
  config: Record<string, JsonValue>
  /** MCP server keys injected dynamically for this thread only (absent from `config.toml`). */
  dynamicMcpServers: ReadonlySet<string>
  /** `config/read` response reused when checking Codex's configured `service_tier`. */
  configResponse?: ConfigReadResponse | null
  window?: ThreadWindow
}

function sessionConfig(
  cwd: string,
  options: SessionOptions,
  folders: readonly string[] = [cwd],
  configured: ConfiguredMcpServers | null = null,
): BuiltSessionConfig {
  const trust_level = options.projectTrusted ? 'trusted' : 'untrusted'
  const features: Record<string, JsonValue> = {
    default_mode_request_user_input: !options.disableDefaultModeRequestUserInput,
    // Codex gates `notifications/tools/list_changed` catalog refreshes behind this flag
    // (off by default since 0.165.0; Kettu requires >= 0.166.0).
    mcp_tool_list_changed: true,
  }
  const config: Record<string, JsonValue> = {
    // Codex keeps a folder's trust by its repository's root, which the user may have trusted.
    projects: Object.fromEntries(
      [...new Set([cwd, ...folders])].map((folder) => [folder, { trust_level }]),
    ),
    features,
    // Codex warns in the thread that an under-development feature is on.
    suppress_unstable_features_warning: true,
    // app-server otherwise keeps a thread loaded, and its writer lock held, for 60 s after Kettu
    // lets go of it, so the user's own Codex cannot open it for that minute.
    thread_unload_delay_secs: 0,
  }
  const reserved = new Set<string>([
    ...(configured?.names ?? []),
    ...(options.mcpServers ?? []).flatMap((server) => server.replaces ?? []),
    ...(options.projectServers ?? []),
  ])
  const used = new Set<string>()
  const entries: [string, JsonValue][] = []
  const autoReplaced: string[] = []
  for (const server of options.mcpServers ?? []) {
    const entry = codexServer(server)
    if (!entry) continue
    const base = server.name.replace(/\s+/g, '_')
    const taken = (candidate: string) => reserved.has(candidate) || used.has(candidate)
    let name = base
    if (taken(name)) {
      if (configured?.enabled.has(base)) autoReplaced.push(base)
      name = `${base}-kettu`
      for (let n = 2; taken(name); n++) name = `${base}-kettu-${n}`
    }
    used.add(name)
    entries.push([name, entry])
  }
  // Codex merges an entry into its own one of the same name, so its own copy is only turned off.
  // When Codex reported its active layers, omit `{ enabled: false }` for keys absent from those
  // layers (such as an untrusted `.codex/config.toml`), and preserve the active layer's minimal
  // transport (`command` or `url`) so Codex 0.177.1+ workspace routing reloads still deserialize a
  // valid disabled `McpServerConfig` instead of rejecting a transport-less `{ enabled: false }`.
  const off = [
    ...(options.mcpServers ?? []).flatMap((server) => server.replaces ?? []),
    ...(options.projectServers ?? []),
    ...autoReplaced,
    ...(options.disableNativeComputerUse && configured !== null
      ? CODEX_COMPUTER_USE_MCP_SERVERS.filter((name) => configured.names.has(name))
      : []),
  ].filter((name) => !used.has(name) && (configured === null || configured.names.has(name)))
  for (const name of new Set(off)) {
    const transport = configured?.transports.get(name)
    entries.push([name, transport ? { ...transport, enabled: false } : { enabled: false }])
  }
  if (entries.length > 0) config.mcp_servers = Object.fromEntries(entries)
  if (options.memory) {
    features.memories = false
    config.memories = { use_memories: false, generate_memories: false }
  }
  if (options.disableNativeComputerUse) {
    features.computer_use = false
    const disabledPlugins: Record<string, JsonValue> = Object.fromEntries(
      CODEX_BUNDLED_COMPUTER_USE_PLUGINS.map((id) => [id, { enabled: false }]),
    )
    for (const pluginId of configured?.computerUsePlugins ?? []) {
      disabledPlugins[pluginId] = { enabled: false }
    }
    config.plugins = disabledPlugins
  }
  return { config, dynamicMcpServers: used }
}

/** A server as a thread's `mcp_servers` entry; none for SSE, which Codex cannot speak. */
function codexServer(server: McpServer): JsonValue | null {
  if (server.type === 'stdio') {
    return {
      command: server.command,
      args: [...server.args],
      ...(server.env.length > 0
        ? { env: Object.fromEntries(server.env.map((v) => [v.name, v.value])) }
        : {}),
    }
  }
  if (server.type === 'sse') return null
  return {
    url: server.url,
    http_headers: Object.fromEntries(server.headers.map((h) => [h.name, h.value])),
    ...(server.autoAllow && server.autoAllow.length > 0
      ? {
          tools: Object.fromEntries(
            server.autoAllow.map((tool) => [tool, { approval_mode: 'approve' }]),
          ),
        }
      : {}),
  }
}

/** What a side question's read-only fork looked at, as the side chat lists it. */
export function sideStep(item: ThreadItem): SideChatStep | null {
  switch (item.type) {
    case 'commandExecution': {
      const action = item.commandActions[0]
      if (action?.type === 'read') return { kind: 'read', title: action.name }
      if (action?.type === 'search')
        return { kind: 'search', title: action.query ?? action.command }
      if (action?.type === 'listFiles')
        return { kind: 'read', title: action.path ?? action.command }
      return { kind: 'run', title: item.command }
    }
    case 'webSearch':
      return { kind: 'search', title: item.query }
    case 'mcpToolCall':
      return { kind: 'other', title: `${item.server} ${item.tool}` }
    default:
      return null
  }
}

/** The servers' paragraphs, Kettu's memory and the role for the model, as a thread takes them. */
function developerInstructions(
  options: SessionOptions,
): { developerInstructions: string } | Record<string, never> {
  const prompts = [
    ...(options.mcpServers ?? []).flatMap((server) =>
      server.type === 'stdio' ? [] : (server.prompt ?? []),
    ),
    ...(options.suggestMarkerPrompt ? [options.suggestMarkerPrompt] : []),
    ...(options.memory ? [options.memory.text] : []),
    ...(options.role ? [options.role] : []),
    ...(options.workspace ? [options.workspace] : []),
    ...(options.botContext ? [options.botContext] : []),
  ]
  return prompts.length > 0 ? { developerInstructions: prompts.join('\n\n') } : {}
}

/** Per-thread streaming marker stripper and turn tracking for Codex next-message suggestions. */
interface CodexSuggestionState {
  stripper: SuggestionMarkerStripper
  itemId: string | null
  pendingMarker: MarkerOutcome | null
  hadReplyText: boolean
}

interface Prompting {
  turnId: string | null
  cancel: boolean
  /** Turn id for which `turn/interrupt` has already been dispatched for this prompt. */
  interruptedTurnId: string | null
  /** True when settled as cancelled before dispatching an outbound turn RPC. */
  cancelledBeforeDispatch: boolean
  resolve(result: PromptResult): void
  reject(error: Error): void
}

interface Running {
  id: string
  usage: TokenUsageBreakdown | null
  error: TurnError | null
}

type ThreadEvent = 'turn' | 'active' | 'inactive'

interface ThreadRecord {
  id: string
  /** The folder the session was opened in; null for a thread Kettu only saw. */
  cwd: string | null
  /** Extra directories outside `cwd` granted to this thread's writable sandbox. */
  additionalDirectories: string[]
  /** Whether history uses paginated item listing or legacy `thread/read` turns. */
  historyMode?: string
  settings: Settings
  /** The settings are the session's own, from its open, not a guess for a thread Kettu saw. */
  known: boolean
  /** Opened for Kettu itself and kept by nobody: an ephemeral thread. */
  hidden: boolean
  prompted: boolean
  mapper: ThreadMapper
  running: Running | null
  prompting: Prompting | null
  /** Turns already settled locally after a failed deferred interrupt, so late notifications are ignored. */
  abandonedTurnIds: Set<string>
  /** Active autonomous turn started by Codex without a Kettu prompt (for example, `/goal`). */
  agentTurnId: string | null
  /** MCP server names injected dynamically via per-thread config (not in `config.toml`). */
  dynamicMcpServers: ReadonlySet<string>
  /** The latest token use Codex reported. */
  usage: ThreadTokenUsage | null
  /** Disk path to the thread's rollout file when reported by app-server. */
  rolloutPath: string | null
  /** Incrementally tracks rollout items to align context usage with Codex compaction accounting. */
  contextTracker: CodexRolloutContextTracker
  /** Latest calibrated active context token count, or null when pending/unavailable. */
  calibratedContextTokens: number | null
  contextSyncInFlight: boolean
  contextSyncQueued: boolean
  /** The skills last read for this thread's folder; null until the first read completes. */
  skills: SkillMetadata[] | null
  /** Monotonic sequence for `skills/list` reads so an older response never overwrites a newer one. */
  skillsSeq: number
  /** The commands last sent to the session, as JSON. */
  commands: string | null
  /** The config last built or sent for the session, as JSON, to skip redundant config patches. */
  configKey: string | null
  /** A command that answers without a turn, while it runs. */
  command: AbortController | null
  /** Told of the thread's turns and status, while a goal waits for its turn. */
  watch: ((event: ThreadEvent) => void) | null
  /** The item of the plan the running turn proposed, which the user is asked about once it ends. */
  plan: string | null
  /** Deferred timer scheduled to present `plan` after the host closes the planning turn. */
  planProposeTimer: ReturnType<typeof setTimeout> | null
  /** The items of questions Codex asked without waiting, each asked of the user once. */
  asked: Set<string>
  /**
   * Sandbox type active for the currently running turn, or null while idle. Prevents mid-turn
   * `thread/settings/update` from flipping MCP approval policy to `never` while the running turn
   * stays locked to a restricted sandbox.
   */
  activeTurnSandbox: SandboxPolicy['type'] | null
  /** Whether a Full access `approvalPolicy: 'never'` sync was deferred until the running turn ends. */
  deferredModeSync: boolean
  /**
   * True when Codex reported `approvalPolicy: 'never'` paired with a non-`dangerFullAccess`
   * sandbox (for example, enterprise or model auto-review constraints). In that state, Codex
   * rejects mutating MCP tool calls unless `approvalPolicy` falls back to `'on-request'`.
   */
  sandboxConstrained: boolean
  /** Latest turn id that finished with `status: 'completed'`, cleared once another turn begins. */
  lastCompletedTurnId: string | null
  /** True when the thread runs on a custom/third-party model provider rather than official OpenAI. */
  customProvider: boolean
  /** Model provider key reported by Codex for this thread (for example `'openai'` or `'kettu_<id>'`). */
  modelProvider: string | null
  /** Count of in-flight `thread/sample` requests on this thread. */
  sampling: number
  /** Tunable effort levels from a third-party provider model when absent from Codex's catalog. */
  customEffortLevels?: readonly string[]
  /**
   * True while this thread follows Codex's own resolved config (`~/.codex/config.toml`) instead of
   * an explicit Kettu mode override. While true, turns omit hardcoded permission overrides so
   * Codex's local config stays in effect.
   */
  followConfigPolicy: boolean
  /** Latest resolved permission policy reported by Codex for this thread. */
  nativePolicy: Pick<ThreadSettings, 'approvalPolicy' | 'approvalsReviewer' | 'sandbox'> | null
}

/** Wire response of Codex 0.164+ `thread/sample`. */
interface ThreadSampleResponse {
  responseId: string
  sourceTurnId: string
  text?: string | null
  inputTokens?: number | null
  cachedInputTokens?: number | null
  outputTokens?: number | null
}

function threadRecord(
  id: string,
  settings: Settings,
  fields: Pick<ThreadRecord, 'cwd' | 'known' | 'hidden' | 'prompted' | 'mapper'> & {
    additionalDirectories?: readonly string[]
  },
): ThreadRecord {
  return {
    id,
    settings,
    ...fields,
    additionalDirectories: [...(fields.additionalDirectories ?? [])],
    running: null,
    prompting: null,
    abandonedTurnIds: new Set(),
    agentTurnId: null,
    dynamicMcpServers: new Set(),
    usage: null,
    rolloutPath: null,
    contextTracker: new CodexRolloutContextTracker(),
    calibratedContextTokens: null,
    contextSyncInFlight: false,
    contextSyncQueued: false,
    skills: null,
    skillsSeq: 0,
    commands: null,
    configKey: null,
    command: null,
    watch: null,
    plan: null,
    planProposeTimer: null,
    asked: new Set(),
    activeTurnSandbox: null,
    deferredModeSync: false,
    sandboxConstrained: false,
    lastCompletedTurnId: null,
    customProvider: false,
    modelProvider: null,
    sampling: 0,
    followConfigPolicy: false,
    nativePolicy: null,
  }
}

export type CodexResumeProviderError =
  { kind: 'missing'; modelProvider: string } | { kind: 'mismatch'; from: string; to: string }

const CODEX_MISSING_PROVIDER_RE =
  /model provider\s+["'`\u201c]?([^"'`\u201d\s,]+)["'`\u201d]?,?\s*which is no longer configured|model provider\s+["'`\u201c]?([^"'`\u201d\s,]+)["'`\u201d]?\s+is no longer configured/i

const CODEX_MISMATCH_PROVIDER_RE =
  /cannot change this thread['\u2019]s model provider from\s+["'`\u201c]?([^"'`\u201d\s]+)["'`\u201d]?\s+to\s+["'`\u201c]?([^"'`\u201d\s]+)["'`\u201d]?\s+on resume/i

/**
 * Parses Codex `thread/resume` failures caused by a missing `model_provider` definition or an
 * immutable `model_provider` mismatch (Codex 0.174+).
 */
export function parseCodexResumeProviderError(error: unknown): CodexResumeProviderError | null {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : typeof error === 'object' && error !== null && 'message' in error
          ? String((error as { message: unknown }).message)
          : ''
  if (!message) return null
  const mismatch = CODEX_MISMATCH_PROVIDER_RE.exec(message)
  if (mismatch?.[1] && mismatch[2]) {
    return { kind: 'mismatch', from: mismatch[1].trim(), to: mismatch[2].trim() }
  }
  const missing = CODEX_MISSING_PROVIDER_RE.exec(message)
  const provider = (missing?.[1] ?? missing?.[2])?.trim()
  if (provider) {
    return { kind: 'missing', modelProvider: provider }
  }
  return null
}

function isCustomModelProvider(modelProvider: string | null | undefined): boolean {
  const trimmed = modelProvider?.trim().toLowerCase()
  return Boolean(trimmed && trimmed !== 'openai')
}

function explicitCodexModelProvider(options: SessionOptions): string | null {
  const fromLaunch = options.providerLaunch?.codexThreadConfig?.modelProvider?.trim()
  if (fromLaunch) return fromLaunch
  const explicit = options.codexModelProvider?.trim()
  if (explicit) return explicit
  if (options.officialProviderIsolation) return 'openai'
  return null
}

const UNKNOWN_SETTINGS: Settings = {
  mode: DEFAULT_MODE,
  collaboration: 'default',
  model: '',
  effort: null,
  serviceTier: null,
}

function stopped(stopReason: PromptResult['stopReason']): PromptResult {
  return { stopReason, tokens: null, models: [] }
}

function isToolResultItem(item: ThreadItem): boolean {
  switch (item.type) {
    case 'commandExecution':
    case 'fileChange':
    case 'mcpToolCall':
    case 'dynamicToolCall':
    case 'collabAgentToolCall':
    case 'webSearch':
    case 'imageView':
    case 'imageGeneration':
    case 'functionCallOutput':
      return true
    default:
      return false
  }
}

type Delivery = { method: string; params: unknown }
type PendingItem =
  { kind: 'notification'; delivery: Delivery } | { kind: 'effects'; effects: MapperEffect[] }

type GeneratedImageFile = Extract<ThreadItem, { type: 'imageGeneration' }> & { savedPath: string }

/** Whether a finished image names its file without carrying the image. */
function lacksGeneratedImage(item: ThreadItem): item is GeneratedImageFile {
  return (
    item.type === 'imageGeneration' &&
    item.status === 'completed' &&
    item.failure == null &&
    !(typeof item.result === 'string' && item.result.trim() !== '') &&
    Boolean(item.savedPath)
  )
}

export interface CodexConnectionTimings {
  /** How long a control-plane RPC stays unanswered before triggering a liveness probe (0 disables). */
  rpcStallProbeMs?: number
  /** How long a liveness probe (`account/read`) waits before declaring app-server unresponsive. */
  livenessTimeoutMs?: number
}

const DEFAULT_RPC_STALL_PROBE_MS = 15_000
const DEFAULT_LIVENESS_TIMEOUT_MS = 10_000

export class CodexConnection implements AgentConnection {
  private readonly rpc: RpcPeer
  private readonly closeTransport: () => void
  private readonly threads = new Map<string, ThreadRecord>()
  private readonly targets = new Map<string, SessionTarget>()
  private readonly pending = new Map<string, { at: number; items: PendingItem[] }>()
  private readonly unregistered = new Set<string>()
  private readonly collectors = new Map<string, (delivery: Delivery) => void>()
  /** Subagent threads, to the thread each runs under. */
  private readonly parents = new Map<string, string>()
  private readonly gate = new ReplayGate((error) =>
    this.hooks.log('error', `Codex event held by a replay: ${(error as Error).message}`),
  )
  /** Formal titles observed for subagent threads (from thread metadata or renames). */
  private readonly subagentTitles = new Map<string, string>()
  /** 当前各线程正阻塞等待用户确认的审批请求数，用于避免切换模式时与阻塞审批互锁。 */
  private readonly openApprovals = new Map<string, number>()
  private readonly activeThreads = new ActiveThreads()
  /** Who waits for `thread/closed`, by thread. */
  private readonly closedWaiters = new Map<string, Set<() => void>>()
  /** The models as last listed, which each turn's service tier is read from. */
  private knownModels: Model[] = []
  private modelsReadAt: number | null = null
  private modelsRead: Promise<Model[]> | null = null
  /** Set when a forced model refresh arrives while a `model/list` read is already in flight. */
  private modelsStale = false
  /** Whether app-server accepts `includeHidden` on `model/list`; cleared if an older server rejects it. */
  private modelsIncludeHidden = true
  /** Whether app-server accepts `modelProviders` on `thread/list`; cleared if an older server rejects it. */
  private threadListModelProviders = true
  /** Set once this Codex process refuses `thread/sample` (< 0.164), skipping further prediction samples. */
  private threadSampleUnsupported = false
  /** Set once this Codex process refuses `thread/archive`, skipping further archive sync calls. */
  private threadArchiveUnsupported = false
  /** Set once this Codex process refuses `thread/unarchive`, skipping further unarchive sync calls. */
  private threadUnarchiveUnsupported = false
  /** Set once this Codex process refuses `thread/name/set`, skipping further title sync calls. */
  private threadNameSetUnsupported = false
  /** Thread names recently pushed by Kettu via `renameSession`, to ignore Codex's immediate echo. */
  private readonly syncedThreadNames = new Map<string, string[]>()
  private initialized = false
  /** The Codex home folder `initialize` reported, for recognizing user-level config files. */
  private codexHome: string | null = null
  /** Recent process-level `configWarning` notifications indexed by trimmed summary. */
  private readonly recentConfigWarnings = new Map<string, ConfigWarningNotification>()
  /** Startup parse/load `configWarning` notifications with file locations not repeated per thread. */
  private readonly startupConfigWarnings = new Map<string, ConfigWarningNotification>()
  /** The skill folders last set on app-server, as JSON. */
  private skillRoots: string | null = null
  private account: AgentAccount | null = null
  /** 最近一次 `account/read` 读到的 ChatGPT 账号原始套餐，用于识别 JWT 是否已刷新或切换。 */
  private lastAuthChatGptPlan: { email: string | null; planType: string } | null = null
  /** 限额接口实时返回的较新套餐标签，防止后续 `refreshToken: false` 读旧 JWT 时倒退覆盖。 */
  private limitPlanOverride: { email: string | null; label: string } | null = null
  /** 已针对某 `(email, label)` 触发过后台令牌刷新的去重键，避免轮询反复刷 OAuth token。 */
  private tokenRefreshAttemptedKey: string | null = null
  /** 正在进行中的后台 OAuth 令牌刷新，供隐藏选项探测等待其落盘后再拉取新套餐模型。 */
  private tokenRefresh: Promise<AgentAccount | null> | null = null
  /** 首轮 initialize 发起的账号查询，供启动阶段 readAuthStatus 复用，避免重复发 RPC。 */
  private initialAccountRead: Promise<AgentAccount | null> | null = null
  /** 递增序号，防止并发 account/read 乱序返回时用旧结果覆盖新结果。 */
  private accountReadSeq = 0
  private accountAppliedSeq = 0
  private readonly startup = new McpStartup()
  private readonly suggestions = new Map<string, CodexSuggestionState>()
  private readonly windows: CodexContextWindows
  private readonly rpcStallProbeMs: number
  private readonly livenessTimeoutMs: number
  private readonly stallTimers = new Set<ReturnType<typeof setTimeout>>()
  private livenessProbe: Promise<boolean> | null = null
  private unresponsiveReported = false

  constructor(
    transport: AgentTransport,
    private readonly hooks: ConnectionHooks,
    private readonly launch: CodexLaunch | null = null,
    timings: CodexConnectionTimings = {},
  ) {
    this.rpcStallProbeMs = timings.rpcStallProbeMs ?? DEFAULT_RPC_STALL_PROBE_MS
    this.livenessTimeoutMs = timings.livenessTimeoutMs ?? DEFAULT_LIVENESS_TIMEOUT_MS
    this.windows = codexContextWindows(launch, (level, message) => hooks.log(level, message))
    const { stream, close } = messageStream(transport)
    this.closeTransport = close
    this.rpc = new RpcPeer(
      stream,
      {
        notification: (method, params) => this.onNotification(method, params),
        request: (method, params, id, signal) => this.onRequest(method, params, id, signal),
        traffic: (direction, message) => hooks.traffic(direction, message),
        log: (level, message) => hooks.log(level, message),
      },
      () => this.closeTransport(),
    )
    void this.rpc.closed.then(() => {
      this.clearStallTimers()
      const closedError = new AgentRequestError('closed', 'The agent connection closed')
      for (const record of this.threads.values()) {
        if (record.prompting !== null || record.agentTurnId !== null || record.running !== null) {
          this.finishCodexSuggestion(record, this.targets.get(record.id), 'abort')
        }
        if (record.agentTurnId === null) continue
        record.agentTurnId = null
        record.running = null
        record.activeTurnSandbox = null
        const target = this.targets.get(record.id)
        if (target) {
          target.apply({
            patches: [],
            effects: [{ kind: 'agentTurn', phase: 'failed', error: closedError }],
          })
        }
      }
      this.suggestions.clear()
      this.pending.clear()
      this.startup.close()
      this.windows.dispose()
    })
  }

  get closed(): Promise<void> {
    return this.rpc.closed
  }

  get isClosed(): boolean {
    return this.rpc.isClosed
  }

  get ownInstructions(): boolean {
    return true
  }

  close(): void {
    this.clearStallTimers()
    for (const record of this.threads.values()) this.clearPlanProposeTimer(record)
    this.rpc.close()
    this.closeTransport()
  }

  private clearStallTimers(): void {
    for (const timer of this.stallTimers) clearTimeout(timer)
    this.stallTimers.clear()
  }

  /**
   * Probes whether `codex app-server`'s JSON-RPC loop still responds to a local-only
   * `account/read({ refreshToken: false })` request. Returns `true` when alive (or already closed)
   * and `false` when the probe timed out with no answer.
   */
  async probeLiveness(timeoutMs = this.livenessTimeoutMs): Promise<boolean> {
    if (this.isClosed || !this.initialized) return true
    if (this.livenessProbe) return this.livenessProbe
    const effectiveMs = Math.max(1, timeoutMs)
    const probe = (async (): Promise<boolean> => {
      const abort = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        abort.abort(new Error(`Codex liveness probe timed out after ${effectiveMs}ms`))
      }, effectiveMs)
      timer.unref?.()
      this.stallTimers.add(timer)
      try {
        await this.rpc.request<GetAccountResponse>(
          'account/read',
          { refreshToken: false },
          undefined,
          abort.signal,
        )
        return true
      } catch (error) {
        if (this.isClosed || error instanceof RpcClosed) return true
        // Any JSON-RPC error answer from app-server still proves the server loop is responsive.
        if (error instanceof RpcError) return true
        if (timedOut || abort.signal.aborted) return false
        return true
      } finally {
        clearTimeout(timer)
        this.stallTimers.delete(timer)
      }
    })().finally(() => {
      if (this.livenessProbe === probe) this.livenessProbe = null
    })
    this.livenessProbe = probe
    return probe
  }

  private reportUnresponsive(reason: string): void {
    if (this.isClosed || this.unresponsiveReported) return
    this.hooks.log('warn', reason)
    // A report nothing acted on must not end the probing, or the connection stays wedged for good.
    this.unresponsiveReported = this.hooks.unresponsive?.(reason) ?? false
  }

  private async rpcRequest<T>(
    method: string,
    params?: unknown,
    options?: { watchStall?: boolean },
  ): Promise<T> {
    const watchStall =
      options?.watchStall === true &&
      this.initialized &&
      this.rpcStallProbeMs > 0 &&
      !this.isClosed &&
      !this.unresponsiveReported
    if (!watchStall) return this.rpc.request<T>(method, params)
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const clearTimer = (): void => {
      if (!timer) return
      clearTimeout(timer)
      this.stallTimers.delete(timer)
      timer = null
    }
    const arm = (): void => {
      if (settled || this.isClosed || this.unresponsiveReported) return
      timer = setTimeout(() => {
        if (timer) this.stallTimers.delete(timer)
        timer = null
        if (settled || this.isClosed || this.unresponsiveReported) return
        void this.probeLiveness().then((alive) => {
          if (settled || this.isClosed || this.unresponsiveReported) return
          if (!alive) {
            this.reportUnresponsive(
              `Codex app-server did not answer liveness probe while waiting on ${method}`,
            )
          }
          arm()
        })
      }, this.rpcStallProbeMs)
      timer.unref?.()
      this.stallTimers.add(timer)
    }
    arm()
    try {
      return await this.rpc.request<T>(method, params)
    } finally {
      settled = true
      clearTimer()
    }
  }

  private clearPlanProposeTimer(record: ThreadRecord): void {
    if (record.planProposeTimer === null) return
    clearTimeout(record.planProposeTimer)
    record.planProposeTimer = null
  }

  // Requests to app-server.

  /** A request of app-server outside any thread, such as its plugins and skills. */
  request<T>(method: string, params?: unknown): Promise<T> {
    return this.call<T>(method, params)
  }

  /**
   * The folders of the skills Kettu adds, which app-server keeps for the whole process, so each
   * thread's start sets them only when they changed. A Codex without the request runs without them.
   */
  private async setSkillRoots(roots: readonly string[] | undefined): Promise<void> {
    if (roots === undefined) return
    const key = JSON.stringify(roots)
    if (key === this.skillRoots) return
    try {
      await this.call('skills/extraRoots/set', { extraRoots: [...roots] })
    } catch (error) {
      if (this.isClosed) throw error
      this.hooks.log('warn', `Could not give Codex Kettu's skills: ${(error as Error).message}`)
    }
    this.skillRoots = key
  }

  private async call<T>(method: string, params?: unknown): Promise<T> {
    if (this.isClosed) {
      throw new AgentRequestError('closed', 'The agent connection closed')
    }
    if (!this.initialized && method !== 'initialize') {
      throw new AgentRequestError('closed', 'The agent connection is not initialized')
    }
    try {
      return await this.rpcRequest<T>(method, params, { watchStall: method !== 'initialize' })
    } catch (error) {
      throw this.toError(error)
    }
  }

  private toError(error: unknown): AgentRequestError {
    if (error instanceof AgentRequestError) return error
    if (error instanceof RpcClosed || this.rpc.isClosed) {
      return new AgentRequestError('closed', 'The agent connection closed')
    }
    if (error instanceof RpcError) {
      // A thread with no rollout, which a thread never prompted is, counts as one Codex lacks.
      const code = NOT_FOUND.test(error.message) ? RESOURCE_NOT_FOUND : error.code
      const message = HELD_ELSEWHERE.test(error.message) ? t('codex.heldElsewhere') : error.message
      return new AgentRequestError('agent_error', message, code, error.data)
    }
    return new AgentRequestError('agent_error', (error as Error)?.message ?? String(error))
  }

  async initialize(appVersion: string, signal?: AbortSignal): Promise<AgentInit> {
    const answer = this.call<InitializeResponse>('initialize', {
      clientInfo: { name: 'Kettu', title: 'Kettu', version: appVersion },
      capabilities: {
        experimentalApi: true,
        requestAttestation: false,
        optOutNotificationMethods: OPTED_OUT,
      },
    })
    if (signal) void answer.catch(() => {})
    const response = await (signal
      ? Promise.race([
          answer,
          new Promise<never>((_, reject) => {
            if (signal.aborted) {
              reject(signal.reason as Error)
              return
            }
            signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true })
          }),
        ])
      : answer)
    this.rpc.notify('initialized')
    this.initialized = true
    this.codexHome =
      typeof response.codexHome === 'string' && response.codexHome.trim()
        ? response.codexHome.trim()
        : null
    // `<client>/<Codex version> (...)`, the only place app-server says its version.
    const version = /^[^/\s]+\/(\S+)/.exec(response.userAgent ?? '')?.[1] ?? null
    this.initialAccountRead = this.refreshAccount()
    return {
      name: 'Codex',
      version,
      capabilities: {
        loadSession: true,
        listSessions: true,
        listAllSessions: true,
        resumeSession: true,
        closeSession: true,
        deleteSession: true,
        archiveSession: true,
        renameSession: true,
        forkSession: true,
        forkAtMessage: true,
        // app-server names no thread by itself; Codex's own clients write the titles.
        ownTitles: null,
        logout: this.launch !== null,
        authStatus: true,
        steering: true,
        quietSteering: true,
        stepSteering: true,
        rewind: true,
        additionalDirectories: true,
        mcpHttp: true,
        // Codex speaks streamable HTTP and stdio to MCP servers; it has no SSE client.
        mcpSse: false,
        mcpStdio: true,
        mcpMergesSameName: true,
        prompt: { image: true, audio: false, embeddedContext: true },
      },
      authMethods: this.authMethods(),
      raw: response,
    }
  }

  /** `codex login` in a terminal; app-server's own sign-in is not for other products to use. */
  private authMethods(): AuthMethodInfo[] {
    const program = this.launch?.spec.command
    if (!program) return []
    const method = (id: string, key: 'chatGpt' | 'deviceCode' | 'apiKey', args: string[]) => ({
      id,
      name: t(`codex.auth.${key}.name`),
      description: t(`codex.auth.${key}.description`),
      type: 'terminal' as const,
      command: program,
      args,
      env: {},
    })
    return [
      method('chat-gpt', 'chatGpt', ['login']),
      method('chat-gpt-device-code', 'deviceCode', ['login', '--device-auth']),
      method('api-key', 'apiKey', ['login', '--with-api-key']),
    ]
  }

  async authenticate(): Promise<void> {
    throw new AgentRequestError('agent_error', 'Codex signs in through `codex login` in a terminal')
  }

  /** `codex logout`, with the program and environment the agent runs with. */
  async logout(): Promise<void> {
    const launch = this.launch
    if (!launch) throw new AgentRequestError('agent_error', t('codex.cannotSignOut'))
    const timeoutMs = 30_000
    const run = await (launch.run ?? runProgram)({
      program: launch.spec.command,
      args: ['logout'],
      cwd: neutralCodexCwd(),
      env: { ...launch.env, ...launch.spec.env },
      platform: launch.platform,
      timeoutMs,
    })
    const failure = programFailure('codex logout', run, timeoutMs)
    if (failure) throw new AgentRequestError('agent_error', failure)
    this.initialAccountRead = null
    this.limitPlanOverride = null
    this.tokenRefreshAttemptedKey = null
    void this.refreshAccount()
  }

  /**
   * 主动向运行中的 app-server 读取最新认证状态：外部终端运行 `codex login` 写入 auth.json 后
   * app-server 不会主动推送 `account/updated`，必须显式发一次 `account/read` 重载凭据；
   * 显式强制刷新时传 `refreshToken: true` 以同步订阅套餐变更。
   */
  async readAuthStatus(options?: { force?: boolean }): Promise<void> {
    if (options?.force) {
      this.initialAccountRead = null
      this.limitPlanOverride = null
      this.tokenRefreshAttemptedKey = null
      await this.refreshAccount({ refreshToken: true })
      return
    }
    const initial = this.initialAccountRead
    if (initial) {
      this.initialAccountRead = null
      await initial
      return
    }
    await this.refreshAccount()
  }

  /** 执行 `account/read`；开启令牌刷新失败时自动回退到缓存凭据，避免断网或外置凭据时丢失账号态。 */
  private async readAccountRpc(refreshToken: boolean): Promise<GetAccountResponse> {
    if (!refreshToken) {
      return this.call<GetAccountResponse>('account/read', { refreshToken: false })
    }
    try {
      return await this.call<GetAccountResponse>('account/read', { refreshToken: true })
    } catch (error) {
      if (this.isClosed || (error instanceof AgentRequestError && error.kind === 'closed')) {
        throw error
      }
      this.hooks.log(
        'warn',
        `Could not refresh the Codex token during account/read, falling back to cached auth: ${(error as Error).message}`,
      )
      return this.call<GetAccountResponse>('account/read', { refreshToken: false })
    }
  }

  /** 将 `account/read` 响应合并到当前账号状态，并在身份或套餐变化时失效模型缓存。 */
  private applyAccountResponse(response: GetAccountResponse, id: string | null): AgentAccount {
    let account = mapAccount(response)
    // A sign-in file caught while it is written has no id to give: the same email keeps its own.
    const known = id ?? (this.account?.email === account.email ? this.account?.id : undefined)
    if (account.kind === 'account' && known) account.id = known
    const workspaceChanged = Boolean(this.account?.id && known && this.account.id !== known)
    const raw = response.account
    let jwtPlanChanged = false
    if (raw?.type === 'chatgpt') {
      const normalizedPlan = raw.planType.trim().toLowerCase()
      const prevAuth = this.lastAuthChatGptPlan
      const sameUnrefreshedJwt =
        prevAuth !== null && prevAuth.email === raw.email && prevAuth.planType === normalizedPlan
      jwtPlanChanged =
        prevAuth !== null && (prevAuth.email !== raw.email || prevAuth.planType !== normalizedPlan)
      this.lastAuthChatGptPlan = { email: raw.email, planType: normalizedPlan }
      if (
        sameUnrefreshedJwt &&
        !workspaceChanged &&
        this.limitPlanOverride !== null &&
        this.limitPlanOverride.email === raw.email
      ) {
        // 本地 JWT 中的套餐未变时，保留服务端限额接口已确认的最新套餐标签。
        account = { ...account, label: this.limitPlanOverride.label }
      } else {
        this.limitPlanOverride = null
      }
    } else {
      this.lastAuthChatGptPlan = null
      this.limitPlanOverride = null
      this.tokenRefreshAttemptedKey = null
    }
    const prev = this.account
    this.account = account
    this.hooks.account(account)
    // 账号登录态、邮箱或订阅套餐发生变化（含后台令牌刷新后 JWT 套餐落盘）时失效模型缓存，重新拉取新账号/套餐对应的模型与档位。
    if (
      jwtPlanChanged ||
      workspaceChanged ||
      (prev !== null &&
        (prev.kind !== account.kind ||
          prev.label !== account.label ||
          prev.email !== account.email))
    ) {
      this.modelsReadAt = null
      void this.readModels({ force: true })
    }
    return account
  }

  /** 用限额接口实时返回的 `planType` 同步 ChatGPT 套餐名，并在发生变化时后台刷新一次本地令牌。 */
  private syncPlanFromLimits(planType: PlanType | null | undefined): void {
    if (this.account?.kind !== 'account') return
    if (planName(planType) === null) return
    const nextLabel = chatGptPlanLabel(planType)
    if (nextLabel === this.account.label) {
      if (
        this.lastAuthChatGptPlan &&
        chatGptPlanLabel(this.lastAuthChatGptPlan.planType) === nextLabel
      ) {
        this.limitPlanOverride = null
      }
      return
    }
    const next: AgentAccount = { ...this.account, label: nextLabel }
    this.account = next
    this.limitPlanOverride = { email: next.email, label: nextLabel }
    this.hooks.account(next)
    this.modelsReadAt = null
    void this.readModels({ force: true })
    const refreshKey = `${next.email ?? ''}\n${nextLabel}`
    if (this.tokenRefreshAttemptedKey !== refreshKey) {
      this.tokenRefreshAttemptedKey = refreshKey
      const refresh = this.refreshAccount({ refreshToken: true }).finally(() => {
        if (this.tokenRefresh === refresh) this.tokenRefresh = null
      })
      this.tokenRefresh = refresh
    }
  }

  /**
   * Applies the answer with the workspace it is for, which only the sign-in file names. A read that
   * began meanwhile does not hold it back; one already applied does.
   */
  private async takeAccountResponse(
    response: GetAccountResponse,
    seq: number,
  ): Promise<AgentAccount | null> {
    const id =
      response.account?.type === 'chatgpt'
        ? await readCodexAccountId(this.effectiveCodexHome(), response.account.email)
        : null
    if (seq < this.accountAppliedSeq) return this.account
    this.accountAppliedSeq = seq
    return this.applyAccountResponse(response, id)
  }

  private async refreshAccount(options?: { refreshToken?: boolean }): Promise<AgentAccount | null> {
    const seq = ++this.accountReadSeq
    const shouldRefreshToken =
      options?.refreshToken === true && (this.account === null || this.account.kind === 'account')
    try {
      const response = await this.readAccountRpc(shouldRefreshToken)
      if (seq !== this.accountReadSeq) return this.account
      return await this.takeAccountResponse(response, seq)
    } catch (error) {
      if (!this.isClosed && !(error instanceof AgentRequestError && error.kind === 'closed')) {
        this.hooks.log('warn', `Could not read the Codex account: ${(error as Error).message}`)
      }
      return null
    }
  }

  /** Rejects with `auth_required` before a session opens on an install with no sign-in. */
  private async requireSignIn(): Promise<void> {
    this.initialAccountRead = null
    const seq = ++this.accountReadSeq
    let response: GetAccountResponse
    try {
      response = await this.call<GetAccountResponse>('account/read', { refreshToken: false })
    } catch (error) {
      // An answer without the login lets the session open; a missing login fails its first turn.
      if (error instanceof AgentRequestError && error.kind === 'closed') throw error
      return
    }
    if (seq === this.accountReadSeq) {
      await this.takeAccountResponse(response, seq)
    }
    if (response.requiresOpenaiAuth && !response.account) {
      throw new AgentRequestError('auth_required', t('codex.signInNeeded'))
    }
  }

  // Sessions.

  /** The models Codex lists, as last read; the first call reads them. */
  private listModels(): Promise<Model[]> {
    return this.modelsReadAt === null ? this.readModels() : Promise.resolve(this.knownModels)
  }

  /**
   * Reads the models Codex lists. It takes seconds when Codex cannot reach its server, so only a
   * read for the agent's options waits for it. A failed or empty read keeps the last non-empty list
   * without caching the empty state.
   */
  private readModels(options?: { force?: boolean }): Promise<Model[]> {
    if (options?.force && this.modelsRead) {
      this.modelsStale = true
      return this.modelsRead
    }
    this.modelsRead ??= (async () => {
      const fetchAll = async (includeHidden: boolean): Promise<Model[]> => {
        const models: Model[] = []
        let cursor: string | null = null
        do {
          const page: ModelListResponse = await this.call<ModelListResponse>('model/list', {
            cursor,
            limit: null,
            ...(includeHidden ? { includeHidden: true } : {}),
          })
          models.push(...page.data)
          cursor = page.nextCursor
        } while (cursor)
        return models
      }
      let latest = this.knownModels
      do {
        this.modelsStale = false
        let models: Model[]
        try {
          models = await fetchAll(this.modelsIncludeHidden)
        } catch (error) {
          const unsupportedHidden =
            this.modelsIncludeHidden &&
            error instanceof AgentRequestError &&
            (error.code === INVALID_PARAMS || error.code === INVALID_REQUEST)
          if (!unsupportedHidden) throw error
          this.modelsIncludeHidden = false
          models = await fetchAll(false)
        }
        if (models.length === 0) continue
        this.knownModels = models
        this.modelsReadAt = Date.now()
        latest = models
        for (const id of this.targets.keys()) {
          const record = this.threads.get(id)
          if (!record) continue
          if (record.skills !== null) this.emitCommands(record, models)
          if (!record.hidden && !this.parents.has(record.id)) this.publishConfig(record, models)
        }
      } while (this.modelsStale && !this.isClosed)
      return latest
    })()
      .catch((error: unknown) => {
        this.hooks.log('warn', `Could not list Codex's models: ${(error as Error).message}`)
        return this.knownModels
      })
      .finally(() => {
        this.modelsRead = null
        this.modelsStale = false
      })
    return this.modelsRead
  }

  async refreshModels(): Promise<void> {
    await this.readModels({ force: true })
  }

  /** Reads the models again in the background once the list held is old, for the next thread. */
  private rereadModels(): void {
    if (this.modelsReadAt === null || Date.now() - this.modelsReadAt < MODELS_REREAD_MS) return
    void this.readModels()
  }

  private async trustRoots(cwd: string, options: SessionOptions): Promise<string[]> {
    const extra = options.additionalDirectories?.filter((dir) => dir.length > 0) ?? []
    if (extra.length === 0) return projectRoots(cwd)
    const dirs = [cwd, ...extra]
    const all = await Promise.all(dirs.map((dir) => projectRoots(dir)))
    return [...new Set([...dirs, ...all.flat()])]
  }

  private async readConfigForSession(cwd: string): Promise<ConfigReadResponse | null> {
    try {
      return await this.call<ConfigReadResponse>('config/read', {
        includeLayers: true,
        cwd,
      })
    } catch (error) {
      if (this.isClosed || (error instanceof AgentRequestError && error.kind === 'closed')) {
        throw error
      }
      // Older Codex releases without `config/read` fall back cleanly.
      return null
    }
  }

  private async configuredMcpServers(
    cwd: string,
    options: SessionOptions,
  ): Promise<{ mcp: ConfiguredMcpServers | null; response: ConfigReadResponse | null }> {
    if (
      (options.mcpServers?.length ?? 0) === 0 &&
      (options.projectServers?.length ?? 0) === 0 &&
      !options.disableNativeComputerUse
    ) {
      return { mcp: null, response: null }
    }
    const response = await this.readConfigForSession(cwd)
    return {
      mcp: response ? extractConfiguredMcp(response, options.projectTrusted === true) : null,
      response,
    }
  }

  /**
   * Resolves Codex's configured `service_tier` when `thread/start` or `thread/resume` returned
   * `serviceTier: null` because the thread's initial model does not advertise that tier. Trusts
   * `null` when the initial model does advertise the configured tier (e.g. account/policy disabled).
   */
  private async configuredServiceTierFallback(
    cwd: string,
    options: SessionOptions,
    modelId: string,
    cachedResponse?: ConfigReadResponse | null,
  ): Promise<string | null> {
    const response =
      cachedResponse !== undefined && cachedResponse !== null
        ? cachedResponse
        : await this.readConfigForSession(cwd)
    if (!response) return null
    const raw = extractConfiguredServiceTier(response, options.projectTrusted === true)
    if (isStandardTier(raw)) return null
    const models = await this.listModels()
    const model = findModel(models, modelId)
    if (resolveServiceTier(raw, model) !== null) return null
    return initialServiceTier(raw, undefined)
  }

  private async buildSessionConfig(
    cwd: string,
    options: SessionOptions,
  ): Promise<BuiltSessionConfig> {
    const [folders, configured] = await Promise.all([
      this.trustRoots(cwd, options),
      this.configuredMcpServers(cwd, options),
    ])
    const built = sessionConfig(cwd, options, folders, configured.mcp)
    const provider = options.providerLaunch?.codexThreadConfig
    if (provider) {
      const window = provider.window
        ? await this.windows.prepare(provider.model, provider.window)
        : undefined
      const providerConfig = provider.config as Record<string, JsonValue>
      return {
        config: { ...built.config, ...providerConfig, ...window?.config },
        window,
        dynamicMcpServers: built.dynamicMcpServers,
        configResponse: configured.response,
      }
    }
    const explicitProvider = explicitCodexModelProvider(options)
    if (explicitProvider) {
      return {
        config: { ...built.config, model_provider: explicitProvider },
        dynamicMcpServers: built.dynamicMcpServers,
        configResponse: configured.response,
      }
    }
    return { ...built, configResponse: configured.response }
  }

  private async record(
    id: string,
    cwd: string,
    response: ThreadResponse,
    hidden: boolean,
    base?: Settings,
    additionalDirectories?: readonly string[],
    customProvider?: boolean,
    customEffortLevels?: readonly string[],
  ): Promise<ThreadRecord> {
    const models = await this.listModels()
    this.rereadModels()
    const modelId = base?.model ?? response.model
    const model = findModel(models, modelId)
    const seen = this.threads.get(id)
    const isCustom =
      customProvider ??
      (isCustomModelProvider(response.modelProvider ?? response.thread.modelProvider) ||
        (seen?.customProvider ?? false))
    const resolvedCustomEffortLevels =
      customEffortLevels !== undefined
        ? customEffortLevels
        : seen?.customEffortLevels !== undefined
          ? seen.customEffortLevels
          : isCustom
            ? providerModelEffortLevels('codex', null)
            : undefined
    const settings: Settings = base
      ? { ...base, effort: effortFor(model, base.effort, resolvedCustomEffortLevels) }
      : {
          mode: modeFromPolicy(response),
          collaboration: response.collaborationMode?.mode ?? 'default',
          model: modelId,
          effort: effortFor(model, response.reasoningEffort, resolvedCustomEffortLevels),
          serviceTier: initialServiceTier(response.serviceTier, model),
        }
    const configContext = { codexHome: this.codexHome, cwd }
    const mapper =
      seen?.mapper ?? new ThreadMapper(configContext, (childId) => this.subagentTitles.has(childId))
    mapper.setConfigContext(configContext)
    const record = threadRecord(id, settings, {
      cwd,
      hidden,
      known: true,
      prompted: false,
      mapper,
      additionalDirectories:
        additionalDirectories !== undefined
          ? additionalDirectories
          : (seen?.additionalDirectories ?? []),
    })
    record.historyMode = response.thread.historyMode ?? seen?.historyMode
    record.usage = seen?.usage ?? null
    record.rolloutPath = response.thread.path ?? seen?.rolloutPath ?? null
    record.customProvider = isCustom
    record.modelProvider =
      response.modelProvider?.trim() ||
      response.thread.modelProvider?.trim() ||
      seen?.modelProvider ||
      null
    record.customEffortLevels = resolvedCustomEffortLevels
    record.nativePolicy = {
      approvalPolicy: response.approvalPolicy,
      approvalsReviewer: response.approvalsReviewer,
      sandbox: response.sandbox,
    }
    if (seen) {
      record.contextTracker = seen.contextTracker
      record.calibratedContextTokens = seen.calibratedContextTokens
      record.dynamicMcpServers = seen.dynamicMcpServers
    }
    this.threads.set(id, record)
    void this.publishCommands(id)
    return record
  }

  private async setup(
    record: ThreadRecord,
    defaultSpeedTier: string | null = null,
  ): Promise<SessionSetup> {
    const models = await this.listModels()
    const config = buildConfig(record.settings, models, record.customEffortLevels)
    record.configKey = JSON.stringify(config)
    return {
      config,
      ...(record.modelProvider ? { modelProvider: record.modelProvider } : {}),
      ...(models.length > 0
        ? {
            modelLevels: buildModelLevels(models),
            modelSpeeds: buildModelSpeeds(models, defaultSpeedTier),
          }
        : {}),
    }
  }

  /**
   * Resolves the permission mode a new Codex session in `cwd` opens with from Codex's local
   * configuration (ignoring untrusted project layers) without starting a thread.
   */
  async defaultMode(cwd: string): Promise<ModeId> {
    const response = await this.readConfigForSession(cwd)
    if (response) {
      return modeFromCodexConfig(extractConfiguredPermissionConfig(response, false))
    }
    if (this.launch) {
      return readCodexDefaultMode(this.launch.env, {
        platform: this.launch.platform,
        specEnv: this.launch.spec.env,
      })
    }
    return DEFAULT_MODE
  }

  /**
   * Resolves Kettu's explicit permission mode override for `options`, or `null` when Kettu should
   * omit permission overrides so Codex follows its own local `~/.codex/config.toml`.
   */
  private explicitInitialMode(options: SessionOptions): ModeId | null {
    const hidden = options.hidden !== undefined
    if (hidden) {
      // `hidden: 'options'` probes Codex's own local config defaults and never runs a turn.
      // Other hidden tasks (`titles`, `limits`, `context`, `sample`, `side`, `suggest`) must
      // never inherit `danger-full-access` from `~/.codex/config.toml`.
      return options.hidden === 'options' ? null : DEFAULT_MODE
    }
    const explicit =
      options.initialMode !== undefined ? (modeOf(options.initialMode)?.id ?? null) : null
    if (options.enforcePermissions === true) {
      if (options.enforcedPermissionMode !== undefined) {
        const ceiling = codexModeForWorkflowPermission(options.enforcedPermissionMode)
        const wanted = explicit ?? (options.fullAccess === true ? 'agent-full-access' : ceiling)
        return clampCodexMode(wanted, ceiling)
      }
      // Scope-gated sessions (`routineScope` without an explicit tier) allow only asking modes
      // (`read-only` or `workspace-write`), failing closed to `read-only`.
      return explicit !== null ? clampCodexMode(explicit, 'workspace-write') : 'read-only'
    }
    if (explicit !== null) return explicit
    if (options.fullAccess === true) return 'agent-full-access'
    return null
  }

  async newSession(cwd: string, options: SessionOptions = {}): Promise<OpenedSession> {
    const codexProvider = options.providerLaunch?.codexThreadConfig
    const explicitProvider = explicitCodexModelProvider(options)
    if (options.hidden === 'options') {
      await this.tokenRefresh?.catch(() => {})
    }
    if (!codexProvider && !isCustomModelProvider(explicitProvider)) await this.requireSignIn()
    // A read of the agent's options has nobody waiting on it, so it lists what Codex offers now.
    if (options.hidden === 'options') await this.readModels({ force: true })
    const hidden = options.hidden !== undefined
    // Pass explicit permission overrides only when Kettu overrides or constrains the mode; when
    // set to "Follow Codex", omit them so Codex resolves `~/.codex/config.toml` directly.
    const explicitModeId = this.explicitInitialMode(options)
    const explicitMode = explicitModeId ? modeOf(explicitModeId) : null
    await this.setSkillRoots(options.skillRoots)
    const builtConfig = await this.buildSessionConfig(cwd, options)
    const rawInitialModel =
      !codexProvider && typeof options.initialModel === 'string' ? options.initialModel.trim() : ''
    const initialModel =
      rawInitialModel &&
      (this.knownModels.length === 0 || findModel(this.knownModels, rawInitialModel) !== undefined)
        ? rawInitialModel
        : null
    const response = await this.call<ThreadResponse>('thread/start', {
      cwd,
      ...(explicitMode
        ? {
            approvalPolicy: explicitMode.approvalPolicy,
            approvalsReviewer: explicitMode.approvalsReviewer,
            sandbox: sandboxMode(explicitMode.sandbox),
          }
        : {}),
      config: builtConfig.config,
      ...(codexProvider
        ? {
            modelProvider: codexProvider.modelProvider,
            model: codexProvider.model,
            serviceTier: STANDARD_SERVICE_TIER,
          }
        : {
            ...(explicitProvider ? { modelProvider: explicitProvider } : {}),
            ...(initialModel ? { model: initialModel } : {}),
          }),
      ...developerInstructions(options),
      ephemeral: hidden,
      experimentalRawEvents: false,
    })
    const effectiveResponse = codexProvider?.model
      ? { ...response, model: codexProvider.model, serviceTier: STANDARD_SERVICE_TIER }
      : response
    const record = await this.record(
      response.thread.id,
      cwd,
      effectiveResponse,
      hidden,
      undefined,
      options.additionalDirectories ?? [],
      Boolean(codexProvider) ||
        isCustomModelProvider(
          response.modelProvider ?? response.thread.modelProvider ?? explicitProvider,
        ),
      options.providerLaunch?.effortLevels,
    )
    record.dynamicMcpServers = builtConfig.dynamicMcpServers
    this.windows.opened(record.id, builtConfig.window)
    if (!codexProvider && !record.customProvider && effectiveResponse.serviceTier === null) {
      const configuredTier = await this.configuredServiceTierFallback(
        cwd,
        options,
        record.settings.model,
        builtConfig.configResponse,
      )
      if (configuredTier !== null) {
        record.settings = { ...record.settings, serviceTier: configuredTier }
      }
    }
    if (explicitModeId !== null) {
      record.followConfigPolicy = false
      record.settings = { ...record.settings, mode: explicitModeId }
    } else {
      record.followConfigPolicy = true
    }
    this.reconcileConstrainedSandbox(record, response.approvalPolicy, response.sandbox)
    if (!hidden && this.startupConfigWarnings.size > 0) {
      for (const warning of this.startupConfigWarnings.values()) {
        this.deliver(record.id, { method: 'configWarning', params: warning })
      }
    }
    return {
      sessionId: record.id,
      ...(await this.setup(
        record,
        codexProvider || record.customProvider ? null : record.settings.serviceTier,
      )),
    }
  }

  private async resume(
    threadId: string,
    cwd: string,
    options: SessionOptions,
  ): Promise<ThreadRecord> {
    const codexProvider = options.providerLaunch?.codexThreadConfig
    const explicitProvider = explicitCodexModelProvider(options)
    if (!codexProvider && !isCustomModelProvider(explicitProvider)) await this.requireSignIn()
    const seen = this.threads.get(threadId)
    const known = seen?.known ? seen.settings : undefined
    const hidden = options.hidden !== undefined
    const explicitModeId = this.explicitInitialMode(options)
    const followSeen = seen?.known === true && seen.followConfigPolicy && explicitModeId === null
    const resolvedModeId: ModeId | null =
      explicitModeId ?? (known && !followSeen ? known.mode : null)
    const mode = resolvedModeId ? modeOf(resolvedModeId) : null
    await this.setSkillRoots(options.skillRoots)
    const builtConfig = await this.buildSessionConfig(cwd, options)
    const resumeKnownModel =
      !codexProvider &&
      known?.model &&
      !(seen?.customProvider && !isCustomModelProvider(explicitProvider))
        ? known.model
        : null
    const response = await this.resumeThread({
      threadId,
      cwd,
      ...(mode
        ? {
            approvalPolicy: mode.approvalPolicy,
            approvalsReviewer: mode.approvalsReviewer,
            sandbox: sandboxMode(mode.sandbox),
          }
        : {}),
      config: builtConfig.config,
      ...(codexProvider
        ? {
            modelProvider: codexProvider.modelProvider,
            model: codexProvider.model,
            serviceTier: STANDARD_SERVICE_TIER,
          }
        : {
            ...(explicitProvider ? { modelProvider: explicitProvider } : {}),
            ...(resumeKnownModel ? { model: resumeKnownModel } : {}),
          }),
      ...developerInstructions(options),
      excludeTurns: true,
    })
    this.activeThreads.note(threadId, response.thread.status)
    const resumedKnown = known && followSeen ? { ...known, mode: modeFromPolicy(response) } : known
    const baseSettings: Settings | undefined =
      resumedKnown && codexProvider
        ? {
            ...resumedKnown,
            model: codexProvider.model || response.model,
            serviceTier: null,
          }
        : resumedKnown && seen?.customProvider && !isCustomModelProvider(response.modelProvider)
          ? { ...resumedKnown, model: response.model }
          : resumedKnown
    const effectiveResponse = codexProvider?.model
      ? { ...response, model: codexProvider.model, serviceTier: STANDARD_SERVICE_TIER }
      : response
    const record = await this.record(
      threadId,
      cwd,
      effectiveResponse,
      hidden,
      baseSettings,
      options.additionalDirectories ?? [],
      Boolean(codexProvider) ||
        isCustomModelProvider(
          response.modelProvider ?? response.thread.modelProvider ?? explicitProvider,
        ),
      options.providerLaunch?.effortLevels,
    )
    record.dynamicMcpServers = builtConfig.dynamicMcpServers
    this.windows.opened(record.id, builtConfig.window)
    if (
      !known &&
      !codexProvider &&
      !record.customProvider &&
      effectiveResponse.serviceTier === null
    ) {
      const configuredTier = await this.configuredServiceTierFallback(
        cwd,
        options,
        record.settings.model,
        builtConfig.configResponse,
      )
      if (configuredTier !== null) {
        record.settings = { ...record.settings, serviceTier: configuredTier }
      }
    }
    if (resolvedModeId !== null) {
      record.followConfigPolicy = false
      record.settings = { ...record.settings, mode: resolvedModeId }
    } else {
      record.followConfigPolicy = true
    }
    this.reconcileConstrainedSandbox(record, response.approvalPolicy, response.sandbox)
    record.prompted = true
    const parentId = subagentParentId(response.thread)
    if (parentId && parentId !== response.thread.id) {
      this.learnChild(response.thread.id, parentId)
      const title = subagentTitle(response.thread)
      if (title) {
        this.noteFormalSubagentTitle(response.thread.id, title, parentId)
        this.toParent(response.thread.id, [
          { kind: 'subagent', sessionId: response.thread.id, canCancel: true, title },
        ])
      }
    }
    return record
  }

  /**
   * `thread/resume`, retrying once via `thread/unarchive` if Codex reports the thread is still
   * archived, and retrying while app-server finishes closing the thread for up to 10 s.
   */
  private async resumeThread(
    params: { threadId: string } & Record<string, unknown>,
  ): Promise<ThreadResponse> {
    const until = Date.now() + CLOSING_WAIT_MS
    let unarchiveAttempted = false
    for (;;) {
      try {
        return await this.call<ThreadResponse>('thread/resume', params)
      } catch (error) {
        if (
          !unarchiveAttempted &&
          !this.isClosed &&
          !this.threadUnarchiveUnsupported &&
          isArchivedThreadError(error)
        ) {
          unarchiveAttempted = true
          this.hooks.log(
            'warn',
            `Codex thread/resume reported archived thread ${params.threadId}; unarchiving and retrying once`,
          )
          try {
            await this.callThreadLifecycle('thread/unarchive', params.threadId)
          } catch (unarchiveError) {
            if (isUnsupportedRpcError(unarchiveError)) {
              this.threadUnarchiveUnsupported = true
              this.hooks.log(
                'warn',
                `Codex does not support thread/unarchive: ${(unarchiveError as Error).message}`,
              )
              throw error
            }
            if (!(
              unarchiveError instanceof AgentRequestError &&
              NOT_ARCHIVED.test(unarchiveError.message)
            )) {
              this.hooks.log(
                'warn',
                `Codex thread/unarchive retry failed for ${params.threadId}: ${(unarchiveError as Error).message}`,
              )
              throw unarchiveError
            }
          }
          continue
        }
        const closing = error instanceof AgentRequestError && CLOSING.test(error.message)
        if (!closing || this.isClosed || Date.now() >= until) throw error
        await this.closedOrAfter(params.threadId, CLOSING_RETRY_MS)
      }
    }
  }

  private closedOrAfter(threadId: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const waiters = this.closedWaiters.get(threadId) ?? new Set<() => void>()
      const done = (): void => {
        clearTimeout(timer)
        waiters.delete(done)
        if (waiters.size === 0) this.closedWaiters.delete(threadId)
        resolve()
      }
      const timer = setTimeout(done, ms)
      waiters.add(done)
      this.closedWaiters.set(threadId, waiters)
    })
  }

  async resumeSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
  ): Promise<SessionSetup> {
    const record = await this.resume(sessionId, cwd, options)
    this.scheduleContextSync(record.id)
    return this.setup(record, record.customProvider ? null : record.settings.serviceTier)
  }

  async readSessionProvider(
    sessionId: string,
  ): Promise<{ modelProvider: string; model?: string | null } | null> {
    const seen = this.threads.get(sessionId)
    if (seen?.modelProvider) {
      return { modelProvider: seen.modelProvider, model: seen.settings.model || null }
    }
    try {
      const { thread } = await this.call<ThreadReadResponse>('thread/read', { threadId: sessionId })
      const modelProvider = thread.modelProvider?.trim()
      if (!modelProvider) return null
      return { modelProvider, model: thread.model ?? null }
    } catch {
      return null
    }
  }

  /** `thread/resume`, then the thread's items to its target, as a replay. */
  async loadSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
  ): Promise<SessionSetup> {
    const record = await this.resume(sessionId, cwd, options)
    await this.gate.run(record.id, () => this.replayTree(record, options.signal))
    this.scheduleContextSync(record.id)
    return this.setup(record, record.customProvider ? null : record.settings.serviceTier)
  }

  /** Replays a thread, then those of its subagents that Kettu shows. */
  private async replayTree(record: ThreadRecord, signal: AbortSignal | undefined): Promise<void> {
    const pace: PaceOptions = {
      signal,
      check: () => {
        if (this.isClosed) throw new AgentRequestError('closed', 'The agent connection closed')
      },
    }
    const replayed = new Set<string>([record.id])
    const queue: Array<{ childId: string; parentId: string }> = []
    const enqueue = (parentId: string, children: string[]): void => {
      for (const childId of children) {
        if (replayed.has(childId)) continue
        replayed.add(childId)
        queue.push({ childId, parentId })
      }
    }
    const rootReplay = await this.replay(record, record.id, pace)
    enqueue(record.id, rootReplay.children)
    while (queue.length > 0) {
      const { childId, parentId } = queue.shift()!
      // A subagent's own history, for a child Kettu shows; still backfill its title from metadata.
      if (!this.targets.has(childId)) {
        await this.backfillSubagentTitle(childId, parentId, null, null)
        continue
      }
      const childRecord = this.threads.get(childId) ?? this.child(childId, parentId)
      try {
        const childReplay = await this.replay(childRecord, record.id, pace)
        await this.backfillSubagentTitle(
          childId,
          parentId,
          childReplay.thread,
          childReplay.firstUserText,
        )
        enqueue(childId, childReplay.children)
      } catch (error: unknown) {
        signal?.throwIfAborted()
        pace.check?.()
        this.hooks.log(
          'warn',
          `Could not replay Codex subagent ${childId}: ${(error as Error).message}`,
        )
        await this.backfillSubagentTitle(childId, parentId, null, null)
      }
    }
  }

  /** The thread's history, oldest first, each item with its turn. */
  private async items(threadId: string): Promise<ThreadItemsListResponse['data']> {
    return (await this.readHistory(threadId)).entries
  }

  /** The thread's history, oldest first, each item with its turn and optional thread metadata. */
  private async readHistory(
    threadId: string,
  ): Promise<{ entries: ThreadItemsListResponse['data']; thread: Thread | null }> {
    const readTurns = async (): Promise<{
      entries: ThreadItemsListResponse['data']
      thread: Thread | null
    }> => {
      const { thread } = await this.call<ThreadReadResponse>('thread/read', {
        threadId,
        includeTurns: true,
      })
      return {
        entries: (thread.turns ?? []).flatMap((turn) =>
          turn.items.map((item) => ({ turnId: turn.id, item })),
        ),
        thread,
      }
    }
    // Legacy rollouts store history in one file and serve turns through `thread/read`.
    if (this.threads.get(threadId)?.historyMode === 'legacy') return readTurns()
    try {
      const entries: ThreadItemsListResponse['data'] = []
      let cursor: string | null = null
      do {
        const page: ThreadItemsListResponse = await this.call<ThreadItemsListResponse>(
          'thread/items/list',
          { threadId, cursor, limit: 200, sortDirection: 'asc' },
        )
        entries.push(...page.data)
        cursor = page.nextCursor
      } while (cursor)
      return { entries, thread: null }
    } catch (error) {
      if (isUnsupportedRpcError(error)) {
        return readTurns()
      }
      throw error
    }
  }

  /** Replays a thread's items to its target; returns discovered subagents and metadata. */
  private async replay(
    record: ThreadRecord,
    rootId: string,
    pace: PaceOptions,
  ): Promise<{
    children: string[]
    thread: Thread | null
    firstUserText: string | null
  }> {
    const { entries, thread } = await this.readHistory(record.id)
    record.mapper.resetSubagentFallbackTitles()
    const children: string[] = []
    const codexHome = this.effectiveCodexHome()
    let firstUserText: string | null = null
    this.gate.seal(rootId)
    const apply = (item: ThreadItem): void => {
      const target = this.targets.get(record.id)
      if (target) target.apply(record.mapper.replay(item, target.context(), record.id))
    }
    await paced(
      entries,
      ({ item }) => {
        if (firstUserText === null && item.type === 'userMessage') {
          firstUserText = firstUserItemText(item.content)
        }
        for (const child of childThreads(item, record.id)) {
          this.learnChild(child, record.id)
          if (!children.includes(child)) children.push(child)
        }
        if (!lacksGeneratedImage(item) || !codexHome) return apply(item)
        return this.hydrateGeneratedImage(record.id, codexHome, item).then(apply)
      },
      pace,
    )
    return { children, thread, firstUserText }
  }

  /** Reads subagent thread metadata during replay and backfills a readable title on its parent. */
  private async backfillSubagentTitle(
    childId: string,
    parentId: string,
    loadedThread: Thread | null,
    firstUserText: string | null,
  ): Promise<void> {
    if (this.isClosed) return
    let thread = loadedThread
    if (!thread) {
      try {
        const response = await this.call<ThreadReadResponse>('thread/read', {
          threadId: childId,
          includeTurns: false,
        })
        thread = response.thread
      } catch {
        thread = null
      }
    }
    const formal =
      (thread ? subagentTitle(thread) : null) ?? this.subagentTitles.get(childId) ?? null
    if (formal) {
      this.noteFormalSubagentTitle(childId, formal, parentId)
      this.toParent(childId, [
        { kind: 'subagent', sessionId: childId, canCancel: true, title: formal },
      ])
      return
    }
    const parentMapper = this.threads.get(parentId)?.mapper
    if (parentMapper?.hasSubagentTitle(childId)) return
    const fallback = normalizeSubagentTitle(firstUserText)
    if (!fallback) return
    parentMapper?.noteSubagentTitled(childId)
    this.toParent(childId, [
      { kind: 'subagent', sessionId: childId, canCancel: true, title: fallback },
    ])
  }

  /**
   * Hydrates a replayed `imageGeneration` item that carries only `savedPath` (no inline `result`)
   * from its thread-scoped folder inside `CODEX_HOME`, keeping the media authorization boundary
   * untouched.
   */
  private async hydrateGeneratedImage(
    threadId: string,
    codexHome: string,
    item: GeneratedImageFile,
  ): Promise<ThreadItem> {
    const data = await readCodexGeneratedImage({
      codexHome,
      threadId,
      savedPath: item.savedPath,
      platform: this.launch?.platform ?? process.platform,
    })
    return data !== null ? { ...item, result: data } : item
  }

  private async resolveForkProviderState(
    from: ThreadRecord | undefined,
    response: ThreadResponse,
    options: SessionOptions,
    overrideModel?: string | null,
    models?: readonly Model[] | null,
  ): Promise<{
    baseSettings: Settings | undefined
    effectiveResponse: ThreadResponse
    isCustom: boolean
    customEffortLevels: readonly string[] | undefined
  }> {
    const codexProvider = options.providerLaunch?.codexThreadConfig
    const explicitProvider = explicitCodexModelProvider(options)
    const reportedProvider =
      response.modelProvider?.trim() || response.thread.modelProvider?.trim() || explicitProvider
    const isCustom = Boolean(codexProvider) || isCustomModelProvider(reportedProvider)
    const source = from?.known ? from.settings : undefined
    const sameCustomProvider =
      Boolean(from?.customProvider) &&
      (!from?.modelProvider ||
        !reportedProvider ||
        from.modelProvider.toLowerCase() === reportedProvider.toLowerCase())
    let baseSettings: Settings | undefined
    if (source && codexProvider) {
      baseSettings = {
        ...source,
        model: codexProvider.model || response.model,
        serviceTier: null,
      }
    } else if (source && isCustom) {
      baseSettings = {
        ...source,
        model: sameCustomProvider ? source.model : response.model,
        serviceTier: null,
      }
    } else if (source && from?.customProvider && !isCustom) {
      const catalog = models ?? (await this.listModels())
      baseSettings = {
        ...source,
        model: response.model,
        serviceTier: initialServiceTier(response.serviceTier, findModel(catalog, response.model)),
      }
    } else {
      baseSettings = source
    }
    const effectiveResponse = codexProvider
      ? {
          ...response,
          model: codexProvider.model || response.model,
          serviceTier: STANDARD_SERVICE_TIER,
        }
      : isCustom
        ? { ...response, serviceTier: STANDARD_SERVICE_TIER }
        : response
    const targetModel = overrideModel ?? baseSettings?.model ?? effectiveResponse.model
    const customEffortLevels =
      options.providerLaunch?.effortLevels !== undefined
        ? options.providerLaunch.effortLevels
        : !codexProvider &&
            isCustom &&
            sameCustomProvider &&
            from?.customEffortLevels !== undefined &&
            targetModel === from.settings.model
          ? from.customEffortLevels
          : undefined
    return { baseSettings, effectiveResponse, isCustom, customEffortLevels }
  }

  async forkSession(
    sessionId: string,
    cwd: string,
    options: SessionOptions = {},
    point?: ForkPoint,
  ): Promise<OpenedSession> {
    const codexProvider = options.providerLaunch?.codexThreadConfig
    const explicitProvider = explicitCodexModelProvider(options)
    const explicitCustomProvider = isCustomModelProvider(explicitProvider)
    if (!codexProvider && !explicitCustomProvider) await this.requireSignIn()
    const from = this.threads.get(sessionId)
    const source = from?.known ? from.settings : undefined
    const lastTurnId = point ? await this.turnOf(sessionId, point) : null
    const hidden = options.hidden !== undefined
    const explicitModeId = this.explicitInitialMode(options)
    const followSource = from?.known === true && from.followConfigPolicy && explicitModeId === null
    const resolvedModeId: ModeId | null =
      explicitModeId ?? (source && !followSource ? source.mode : null)
    const mode = resolvedModeId ? modeOf(resolvedModeId) : null
    await this.setSkillRoots(options.skillRoots)
    const builtConfig = await this.buildSessionConfig(cwd, options)
    const switchingProviderKind =
      !codexProvider &&
      explicitProvider !== null &&
      from !== undefined &&
      from.customProvider !== explicitCustomProvider
    const response = await this.call<ThreadResponse>('thread/fork', {
      threadId: sessionId,
      ...(lastTurnId ? { lastTurnId } : {}),
      cwd,
      ...(mode
        ? {
            approvalPolicy: mode.approvalPolicy,
            approvalsReviewer: mode.approvalsReviewer,
            sandbox: sandboxMode(mode.sandbox),
          }
        : {}),
      // A fork takes the model and effort of the configuration, not of its source.
      ...(codexProvider
        ? {
            modelProvider: codexProvider.modelProvider,
            model: codexProvider.model,
            serviceTier: STANDARD_SERVICE_TIER,
          }
        : {
            ...(source && !switchingProviderKind ? { model: source.model } : {}),
            ...(explicitProvider ? { modelProvider: explicitProvider } : {}),
            ...(explicitCustomProvider ? { serviceTier: STANDARD_SERVICE_TIER } : {}),
          }),
      config: builtConfig.config,
      ...developerInstructions(options),
      ephemeral: hidden,
      excludeTurns: true,
    })
    const { baseSettings, effectiveResponse, isCustom, customEffortLevels } =
      await this.resolveForkProviderState(from, response, options)
    const record = await this.record(
      response.thread.id,
      cwd,
      effectiveResponse,
      hidden,
      baseSettings,
      options.additionalDirectories ?? [],
      isCustom,
      customEffortLevels,
    )
    record.dynamicMcpServers = builtConfig.dynamicMcpServers
    this.windows.opened(record.id, builtConfig.window)
    if (resolvedModeId !== null) {
      record.followConfigPolicy = false
      record.settings = { ...record.settings, mode: resolvedModeId }
    } else {
      record.followConfigPolicy = true
      record.settings = { ...record.settings, mode: modeFromPolicy(response) }
    }
    this.reconcileConstrainedSandbox(record, response.approvalPolicy, response.sandbox)
    record.prompted = true
    return {
      sessionId: record.id,
      ...(await this.setup(record, record.customProvider ? null : record.settings.serviceTier)),
    }
  }

  /**
   * The turn that ends at `point`: the turn of the agent message with its id, or of the nth agent
   * message with its text, for a message whose id Codex does not know.
   */
  private async turnOf(threadId: string, point: ForkPoint): Promise<string> {
    const entries = await this.items(threadId)
    const byId = entries.find((entry) => entry.item.id === point.messageId)
    if (byId) return byId.turnId
    const same = entries.filter(
      (entry) =>
        entry.item.type === 'agentMessage' &&
        (entry.item.text === point.text ||
          stripSuggestionMarker(entry.item.text).text === point.text),
    )
    const byText = same[point.occurrence - 1]
    if (byText) return byText.turnId
    throw new AgentRequestError('agent_error', t('codex.noForkPoint'))
  }

  // `thread/revert` finds only a thread the app-server has loaded; one it loaded itself would keep
  // the options it last ran with, without Kettu's MCP server.
  readonly rewindsOpen = true

  /** Only a paginated thread's history can be cut; a legacy one keeps it in one rollout. */
  async canRewind(sessionId: string): Promise<boolean> {
    const { thread } = await this.call<ThreadReadResponse>('thread/read', { threadId: sessionId })
    return thread.historyMode === 'paginated'
  }

  /** `thread/revert` before the turn the prompt `point` names started; the thread keeps its id. */
  async rewindSession(
    sessionId: string,
    _cwd: string,
    point: RewindPoint,
  ): Promise<RewoundSession> {
    const known = this.threads.get(sessionId)
    let readThread: Thread | null = null
    let customProvider =
      this.isCustomProviderThread(sessionId) || isCustomModelProvider(known?.modelProvider)
    if (!known && !customProvider) {
      const response = await this.call<ThreadReadResponse>('thread/read', { threadId: sessionId })
      readThread = response.thread
      customProvider = isCustomModelProvider(readThread.modelProvider)
    }
    if (!customProvider) await this.requireSignIn()
    const canRewind = readThread
      ? readThread.historyMode === 'paginated'
      : await this.canRewind(sessionId)
    if (!canRewind) {
      throw new AgentRequestError('agent_error', t('rewind.olderThread'))
    }
    const target = await this.turnStartedBy(sessionId, point)
    try {
      await this.call<ThreadRevertResponse>('thread/revert', {
        threadId: sessionId,
        beforeTurnId: target.turnId,
      })
    } catch (error) {
      if (!target.unverifiedRef || !isInvalidTurnRefError(error, target.turnId)) throw error
      let fallbackTurnId: string
      try {
        fallbackTurnId = await this.turnByText(sessionId, point)
      } catch (fallbackError) {
        if (
          fallbackError instanceof RewindPointMissingError ||
          this.isClosed ||
          (fallbackError instanceof AgentRequestError && fallbackError.kind === 'closed')
        ) {
          throw fallbackError
        }
        throw error
      }
      if (fallbackTurnId === target.turnId) throw error
      await this.call<ThreadRevertResponse>('thread/revert', {
        threadId: sessionId,
        beforeTurnId: fallbackTurnId,
      })
    }
    const record = this.threads.get(sessionId)
    if (record) {
      record.contextTracker.reset()
      record.calibratedContextTokens = null
      this.scheduleContextSync(sessionId)
    }
    return { sessionId }
  }

  /**
   * The turn a prompt started: the one `turn/start` answered with, when the thread still has it
   * (or when the server cannot list turns, to be validated directly by `thread/revert`), else the
   * turn of the nth user message with the prompt's text.
   */
  private async turnStartedBy(
    threadId: string,
    point: RewindPoint,
  ): Promise<{ turnId: string; unverifiedRef: boolean }> {
    const ref = point.ref !== null && point.ref.trim() !== '' ? point.ref : null
    if (ref !== null) {
      const ids = await this.turnIds(threadId)
      if (ids === null) return { turnId: ref, unverifiedRef: true }
      if (ids.has(ref)) return { turnId: ref, unverifiedRef: false }
    }
    return { turnId: await this.turnByText(threadId, point), unverifiedRef: false }
  }

  private async turnByText(threadId: string, point: RewindPoint): Promise<string> {
    const text = point.text.trim()
    const same = text
      ? (await this.items(threadId)).filter(
          ({ item }) =>
            item.type === 'userMessage' &&
            item.content.some(
              (input) =>
                input.type === 'text' && unwrapSubagentNotification(input.text).includes(text),
            ),
        )
      : []
    const found = same[point.occurrence - 1]
    if (found) return found.turnId
    throw new RewindPointMissingError(t('rewind.noPoint'))
  }

  /**
   * The thread's turn ids, or null when the server does not support listing turns via either
   * `thread/turns/list` or `thread/read` (`turns`).
   */
  private async turnIds(threadId: string): Promise<Set<string> | null> {
    try {
      const ids = new Set<string>()
      let cursor: string | null = null
      do {
        const page: ThreadTurnsListResponse = await this.call<ThreadTurnsListResponse>(
          'thread/turns/list',
          { threadId, cursor, limit: 200, itemsView: 'notLoaded' },
        )
        for (const turn of page.data) ids.add(turn.id)
        cursor = page.nextCursor
      } while (cursor)
      return ids
    } catch (error) {
      if (!isUnsupportedRpcError(error)) throw error
      return this.readTurnIds(threadId)
    }
  }

  private async readTurnIds(threadId: string): Promise<Set<string> | null> {
    try {
      const { thread } = await this.call<ThreadReadResponse>('thread/read', {
        threadId,
        includeTurns: true,
      })
      const ids = new Set<string>()
      for (const turn of thread.turns ?? []) {
        if (typeof turn?.id === 'string' && turn.id !== '') ids.add(turn.id)
      }
      return ids.size > 0 ? ids : null
    } catch (error) {
      if (
        isUnsupportedRpcError(error) ||
        (error instanceof AgentRequestError &&
          error.kind === 'agent_error' &&
          error.code === INVALID_PARAMS)
      ) {
        return null
      }
      throw error
    }
  }

  /**
   * Answers a side question in an ephemeral fork of the thread as it stands, read only, with every
   * approval declined: the fork keeps the session's tools and instructions, so its prompt starts as
   * the session's does and reads its cache. No last turn is named, which Codex forks as if the
   * source had been interrupted now: a running turn's finished parts are in the fork, the source
   * runs on.
   */
  async sideQuestion(
    sessionId: string,
    ask: SideQuestion,
    events: SideAnswerEvents,
    signal: AbortSignal,
  ): Promise<SideAnswer> {
    const options = ask.options ?? {}
    const codexProvider = options.providerLaunch?.codexThreadConfig
    const explicitProvider = explicitCodexModelProvider(options)
    const explicitCustomProvider = isCustomModelProvider(explicitProvider)
    if (!codexProvider && !explicitCustomProvider) await this.requireSignIn()
    const parent = this.threads.get(sessionId)
    if (!parent?.cwd) {
      throw new AgentRequestError('agent_error', t('agentRun.notOpen', { id: sessionId }))
    }
    const cwd = parent.cwd
    signal.throwIfAborted()
    const source = parent.known ? parent.settings : undefined
    const wantedModel = typeof ask.model === 'string' && ask.model.trim() !== '' ? ask.model : null
    const wantedEffort =
      typeof ask.effort === 'string' && ask.effort.trim() !== '' ? ask.effort : null
    const hasOverrides =
      wantedModel !== null || wantedEffort !== null || typeof ask.fast === 'boolean'
    const models =
      ask.lightweight || hasOverrides
        ? codexProvider
          ? await this.listModels().catch(() => null)
          : await this.listModels()
        : null
    signal.throwIfAborted()
    const switchingProviderKind =
      !codexProvider &&
      explicitProvider !== null &&
      parent.customProvider !== explicitCustomProvider
    const forkModel =
      wantedModel ?? codexProvider?.model ?? (switchingProviderKind ? undefined : source?.model)
    const targetModel = models && forkModel ? findModel(models, forkModel) : undefined
    const targetCustomProvider =
      Boolean(codexProvider) ||
      explicitCustomProvider ||
      (parent.customProvider && !wantedModel && explicitProvider === null)
    let forkServiceTier: string | undefined
    if (codexProvider || explicitCustomProvider) {
      forkServiceTier = STANDARD_SERVICE_TIER
    } else if (targetCustomProvider) {
      if (ask.lightweight || ask.fast === false || source?.serviceTier) {
        forkServiceTier = STANDARD_SERVICE_TIER
      }
    } else if (ask.lightweight) {
      forkServiceTier =
        serviceTierParam({ serviceTier: null }, targetModel) ??
        (!targetModel && source?.serviceTier ? STANDARD_SERVICE_TIER : undefined)
    } else if (typeof ask.fast === 'boolean') {
      const desiredTier = ask.fast ? (fastTier(targetModel) ?? 'priority') : null
      forkServiceTier =
        serviceTierParam({ serviceTier: desiredTier }, targetModel) ??
        (!targetModel && ask.fast === false && source?.serviceTier
          ? STANDARD_SERVICE_TIER
          : undefined)
    }
    // Without auto-allowed tools every tool call asks, and a thread without a target declines it.
    const servers = (options.mcpServers ?? []).map((server) =>
      server.type === 'stdio' ? server : { ...server, autoAllow: [] },
    )
    this.hooks.traffic('out', { method: 'sideQuestion', sessionId })
    // Keep `developerInstructions` identical to the parent thread so OpenAI prompt caching stays
    // warm across the entire inherited history; `SIDE_INSTRUCTIONS` goes in the tail user turn.
    const builtConfig = await this.buildSessionConfig(cwd, { ...options, mcpServers: servers })
    const response = await this.call<ThreadResponse>('thread/fork', {
      threadId: sessionId,
      cwd,
      approvalPolicy: 'never',
      sandbox: 'read-only',
      ...(codexProvider
        ? { modelProvider: codexProvider.modelProvider }
        : explicitProvider
          ? { modelProvider: explicitProvider }
          : {}),
      ...(forkModel ? { model: forkModel } : {}),
      ...(forkServiceTier !== undefined ? { serviceTier: forkServiceTier } : {}),
      config: builtConfig.config,
      ...developerInstructions(options),
      ephemeral: true,
      excludeTurns: true,
    })
    const { baseSettings, effectiveResponse, isCustom, customEffortLevels } =
      await this.resolveForkProviderState(parent, response, options, wantedModel, models)
    const record = await this.record(
      response.thread.id,
      cwd,
      effectiveResponse,
      true,
      baseSettings,
      [],
      isCustom,
      customEffortLevels,
    )
    record.dynamicMcpServers = builtConfig.dynamicMcpServers
    this.windows.opened(record.id, builtConfig.window)
    if (ask.lightweight) {
      record.settings = suggestionSettings(
        record.settings,
        models ?? (await this.listModels().catch(() => [])),
        record.customEffortLevels,
      )
    } else if (hasOverrides) {
      record.settings = sideQuestionSettings(
        record.settings,
        models ?? (await this.listModels().catch(() => [])),
        {
          model: wantedModel,
          effort: wantedEffort,
          fast: record.customProvider ? false : (ask.fast ?? null),
        },
        record.customEffortLevels,
      )
    }
    record.prompted = true
    const threadId = record.id
    const done: string[] = []
    let current = ''
    const sideStripper = new SuggestionMarkerStripper()
    let activeTurnId: string | null = null
    let closed = false
    const answer = (): string => [...done, ...(current ? [current] : [])].join('\n\n')
    const steerHandle: SideTurnSteerHandle = {
      steer: async (text: string, images) => {
        if (closed || signal.aborted) return 'promptRequired'
        const currentRecord = this.threads.get(threadId)
        if (!currentRecord || (!currentRecord.running && !currentRecord.prompting)) {
          return 'promptRequired'
        }
        const turnId = currentRecord.running?.id ?? currentRecord.prompting?.turnId ?? activeTurnId
        if (!turnId) return 'promptRequired'
        try {
          await this.rpcRequest(
            'turn/steer',
            {
              threadId,
              input: userInputs(sidePromptBlocks(text, images)),
              expectedTurnId: turnId,
            },
            { watchStall: true },
          )
          return 'injected'
        } catch (error) {
          if (
            error instanceof RpcError &&
            (error.code === METHOD_NOT_FOUND ||
              (error.code === INVALID_REQUEST && /turn/i.test(error.message)))
          ) {
            return 'promptRequired'
          }
          throw this.toError(error)
        }
      },
    }
    this.pending.delete(threadId)
    this.collectors.set(threadId, ({ method, params }) => {
      const p = params as { item?: ThreadItem; delta?: unknown }
      if (method === 'item/agentMessage/delta' && typeof p.delta === 'string') {
        const clean = sideStripper.push(p.delta)
        if (clean !== '') {
          current += clean
          events.text(answer())
        }
      } else if (method === 'item/completed' && p.item?.type === 'agentMessage') {
        sideStripper.reset()
        current = ''
        const cleaned = stripSuggestionMarker(p.item.text).text
        if (cleaned !== '') done.push(cleaned)
        events.text(answer())
      } else if (method === 'item/started' && p.item) {
        const step = sideStep(p.item)
        if (step) events.step(step)
      }
    })
    const stop = (): void => {
      closed = true
      activeTurnId = null
      events.steerHandle?.(null)
      void this.cancel(threadId).catch(() => {})
    }
    signal.addEventListener('abort', stop)
    try {
      signal.throwIfAborted()
      const result = await this.prompt(
        threadId,
        sidePromptBlocks(forkPrompt(ask), ask.images),
        (turnId) => {
          activeTurnId = turnId
          if (!closed && !signal.aborted) events.steerHandle?.(steerHandle)
        },
      )
      const tail = sideStripper.finish(result.stopReason === 'end_turn' ? 'end' : 'abort')
      if (tail.text !== '') {
        current += tail.text
        events.text(answer())
      }
      return {
        text: answer(),
        synthetic: false,
        tokens: result.tokens,
        model: record.settings.model || null,
      }
    } finally {
      closed = true
      activeTurnId = null
      events.steerHandle?.(null)
      signal.removeEventListener('abort', stop)
      this.collectors.delete(threadId)
      await this.removeHidden(threadId, (message) =>
        this.hooks.ignored(threadId, `side question fork not removed: ${message}`),
      )
    }
  }

  /**
   * Samples a next-message suggestion via Codex 0.164+ native `thread/sample` without forking the
   * thread or mutating its prompt prefix. Older servers lacking `thread/sample` degrade silently.
   */
  async sampleNextMessage(
    sessionId: string,
    prompt: string,
    signal: AbortSignal,
    expectedTurnId?: string | null,
  ): Promise<SampleNextMessageResult | null> {
    if (this.threadSampleUnsupported || this.isClosed || signal.aborted) return null
    const record = this.threads.get(sessionId)
    if (!record || record.hidden || record.running || record.prompting || record.agentTurnId)
      return null
    const turnId = expectedTurnId ?? record.lastCompletedTurnId
    if (!turnId) return null
    if (
      expectedTurnId &&
      record.lastCompletedTurnId &&
      record.lastCompletedTurnId !== expectedTurnId
    ) {
      return null
    }
    let requestId: RequestId | null = null
    const cancelRemote = (): void => {
      if (requestId !== null && !this.isClosed) {
        void this.rpc.request('thread/sample/cancel', { requestId }).catch(() => {})
      }
    }
    const pending = this.rpc.request<ThreadSampleResponse>(
      'thread/sample',
      {
        threadId: sessionId,
        expectedTurnId: turnId,
        prompt,
        effort: 'low',
        threadSource: 'composer_predictions',
        turnTrigger: 'composer_predictions',
        responsesapiClientMetadata: { generation_trigger: 'composer_prediction' },
      },
      (id) => {
        requestId = id
      },
    )
    // Suppress unhandled rejection if abort wins the race before the RPC settles.
    pending.catch(() => {})
    let onAbort: (() => void) | null = null
    record.sampling++
    try {
      const response = await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          onAbort = () => {
            cancelRemote()
            reject(signal.reason ?? new Error('Aborted'))
          }
          if (signal.aborted) onAbort()
          else signal.addEventListener('abort', onAbort, { once: true })
        }),
      ])
      if (signal.aborted || record.running || record.prompting) return null
      const inputTokens = typeof response.inputTokens === 'number' ? response.inputTokens : null
      const cachedInputTokens =
        typeof response.cachedInputTokens === 'number' ? response.cachedInputTokens : 0
      const outputTokens = typeof response.outputTokens === 'number' ? response.outputTokens : null
      const tokens: TokenTotals | null =
        inputTokens !== null && outputTokens !== null
          ? {
              total: inputTokens + outputTokens,
              input: Math.max(0, inputTokens - cachedInputTokens),
              output: outputTokens,
              thought: null,
              cacheRead: cachedInputTokens > 0 ? cachedInputTokens : null,
              cacheWrite: null,
            }
          : null
      return {
        text: typeof response.text === 'string' ? response.text : null,
        sourceTurnId: response.sourceTurnId,
        tokens,
        model: record.settings.model || null,
      }
    } catch (error) {
      if (signal.aborted) return null
      const mapped = this.toError(error)
      if (isUnsupportedRpcError(mapped)) {
        this.threadSampleUnsupported = true
        return null
      }
      throw mapped
    } finally {
      record.sampling = Math.max(0, record.sampling - 1)
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  /** Runs a thread lifecycle RPC (`thread/archive`, `thread/unarchive`, `thread/delete`, `thread/name/set`), retrying while Codex finishes closing the thread. */
  private async callThreadLifecycle<T>(
    method: string,
    threadId: string,
    extra?: Record<string, unknown>,
  ): Promise<T> {
    const until = Date.now() + CLOSING_WAIT_MS
    for (;;) {
      try {
        return await this.call<T>(method, extra ? { threadId, ...extra } : { threadId })
      } catch (error) {
        const closing = error instanceof AgentRequestError && CLOSING.test(error.message)
        if (!closing || this.isClosed || Date.now() >= until) throw error
        await this.closedOrAfter(threadId, CLOSING_RETRY_MS)
      }
    }
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.call('thread/unsubscribe', { threadId: sessionId })
    this.windows.closed(sessionId)
  }

  async archiveSession(sessionId: string): Promise<void> {
    if (this.threadArchiveUnsupported) return
    try {
      await this.callThreadLifecycle('thread/archive', sessionId)
    } catch (error) {
      if (isUnsupportedRpcError(error)) {
        this.threadArchiveUnsupported = true
        this.hooks.log('warn', `Codex does not support thread/archive: ${(error as Error).message}`)
        return
      }
      if (
        error instanceof AgentRequestError &&
        (error.code === RESOURCE_NOT_FOUND || ALREADY_ARCHIVED.test(error.message))
      ) {
        return
      }
      throw error
    }
  }

  async unarchiveSession(sessionId: string): Promise<void> {
    if (this.threadUnarchiveUnsupported) return
    try {
      await this.callThreadLifecycle('thread/unarchive', sessionId)
    } catch (error) {
      if (isUnsupportedRpcError(error)) {
        this.threadUnarchiveUnsupported = true
        this.hooks.log(
          'warn',
          `Codex does not support thread/unarchive: ${(error as Error).message}`,
        )
        return
      }
      if (
        error instanceof AgentRequestError &&
        (error.code === RESOURCE_NOT_FOUND || NOT_ARCHIVED.test(error.message))
      ) {
        return
      }
      throw error
    }
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    if (this.threadNameSetUnsupported) return
    const name = title.trim().replace(/\s+/g, ' ')
    if (!sessionId || !name) return
    this.noteSyncedThreadName(sessionId, name)
    try {
      await this.callThreadLifecycle('thread/name/set', sessionId, { name })
    } catch (error) {
      this.unnoteSyncedThreadName(sessionId, name)
      if (isUnsupportedRpcError(error)) {
        this.threadNameSetUnsupported = true
        this.hooks.log(
          'warn',
          `Codex does not support thread/name/set: ${(error as Error).message}`,
        )
        return
      }
      if (error instanceof AgentRequestError && error.code === RESOURCE_NOT_FOUND) {
        return
      }
      throw error
    }
  }

  async deleteSession(sessionId: string): Promise<void> {
    try {
      await this.callThreadLifecycle('thread/delete', sessionId)
    } catch (error) {
      if (error instanceof AgentRequestError && error.code === RESOURCE_NOT_FOUND) {
        this.threads.delete(sessionId)
        this.syncedThreadNames.delete(sessionId)
        return
      }
      throw error
    }
    this.threads.delete(sessionId)
    this.syncedThreadNames.delete(sessionId)
  }

  async listSessions(
    cwd: string | null,
    cursor: string | null,
  ): Promise<{ sessions: ListedSession[]; nextCursor: string | null }> {
    const fetchPage = (includeModelProviders: boolean): Promise<ThreadListResponse> =>
      this.call<ThreadListResponse>('thread/list', {
        cwd,
        cursor,
        sourceKinds: LISTED_SOURCES,
        ...(includeModelProviders ? { modelProviders: [] } : {}),
      })
    let response: ThreadListResponse
    try {
      response = await fetchPage(this.threadListModelProviders)
    } catch (error) {
      const unsupportedModelProviders =
        this.threadListModelProviders &&
        error instanceof AgentRequestError &&
        error.kind === 'agent_error' &&
        (error.code === INVALID_PARAMS ||
          error.code === INVALID_REQUEST ||
          SCHEMA_MISMATCH_FIELD.test(error.message))
      if (!unsupportedModelProviders) throw error
      this.threadListModelProviders = false
      response = await fetchPage(false)
    }
    return {
      sessions: response.data
        .filter((thread) => !thread.parentThreadId && !thread.ephemeral)
        .map((thread) => ({
          sessionId: thread.id,
          title: listedTitle(thread),
          updatedAt: new Date(thread.updatedAt * 1000).toISOString(),
          cwd: thread.cwd,
        })),
      nextCursor: response.nextCursor,
    }
  }

  // Routing.

  register(sessionId: string, target: SessionTarget): void {
    this.targets.set(sessionId, target)
    this.unregistered.delete(sessionId)
    const early = this.pending.get(sessionId)
    if (early) {
      this.pending.delete(sessionId)
      for (const item of early.items) {
        if (item.kind === 'notification') this.toTarget(sessionId, target, item.delivery)
        else target.apply({ patches: [], effects: item.effects } satisfies MapperOutput)
      }
    }
    void this.publishCommands(sessionId)
  }

  unregister(sessionId: string, target?: SessionTarget, options?: { unload?: boolean }): void {
    if (target && this.targets.get(sessionId) !== target) return
    this.targets.delete(sessionId)
    if (options?.unload) return
    this.pending.delete(sessionId)
    this.suggestions.delete(sessionId)
    const record = this.threads.get(sessionId)
    if (record) {
      this.clearPlanProposeTimer(record)
      record.commands = null
      record.agentTurnId = null
    }
    this.unregistered.add(sessionId)
    if (this.unregistered.size > CLOSED_THREADS) {
      this.unregistered.delete(this.unregistered.values().next().value!)
    }
  }

  reopen(sessionId: string): void {
    this.unregistered.delete(sessionId)
  }

  rootOf(id: string): string {
    let current = id
    for (let depth = 0; depth < 16; depth++) {
      if (this.targets.has(current)) return current
      const parent = this.parents.get(current)
      if (!parent) break
      current = parent
    }
    return this.targets.has(current) ? current : (this.parents.get(id) ?? id)
  }

  private learnChild(child: string, parent: string): void {
    if (child === parent || this.parents.get(child) === parent) return
    this.parents.delete(child)
    this.parents.set(child, parent)
    if (this.parents.size > KNOWN_CHILDREN) this.parents.delete(this.parents.keys().next().value!)
  }

  private noteFormalSubagentTitle(childId: string, title: string, parentId?: string): void {
    this.subagentTitles.delete(childId)
    this.subagentTitles.set(childId, title)
    if (this.subagentTitles.size > KNOWN_CHILDREN) {
      this.subagentTitles.delete(this.subagentTitles.keys().next().value!)
    }
    const parent = parentId ?? this.parents.get(childId)
    if (parent) this.threads.get(parent)?.mapper.noteSubagentTitled(childId)
  }

  private noteSyncedThreadName(threadId: string, name: string): void {
    const pending = this.syncedThreadNames.get(threadId) ?? []
    pending.push(name)
    if (pending.length > 8) pending.shift()
    this.syncedThreadNames.delete(threadId)
    this.syncedThreadNames.set(threadId, pending)
    if (this.syncedThreadNames.size > KNOWN_CHILDREN) {
      this.syncedThreadNames.delete(this.syncedThreadNames.keys().next().value!)
    }
  }

  private unnoteSyncedThreadName(threadId: string, name: string): void {
    const pending = this.syncedThreadNames.get(threadId)
    if (!pending) return
    const index = pending.lastIndexOf(name)
    if (index !== -1) pending.splice(index, 1)
    if (pending.length === 0) this.syncedThreadNames.delete(threadId)
  }

  private consumeSyncedThreadName(threadId: string, rawName: string): boolean {
    const pending = this.syncedThreadNames.get(threadId)
    if (!pending) return false
    const normalized = rawName.trim().replace(/\s+/g, ' ')
    if (!normalized) return false
    const index = pending.indexOf(normalized)
    if (index === -1) return false
    pending.splice(index, 1)
    if (pending.length === 0) this.syncedThreadNames.delete(threadId)
    return true
  }

  private child(id: string, parent: string): ThreadRecord {
    const from = this.threads.get(parent)
    const cwd = from?.cwd ?? null
    const record = threadRecord(id, from ? { ...from.settings } : { ...UNKNOWN_SETTINGS }, {
      cwd,
      hidden: false,
      known: false,
      prompted: true,
      mapper: new ThreadMapper({ codexHome: this.codexHome, cwd }, (childId) =>
        this.subagentTitles.has(childId),
      ),
    })
    if (from) {
      record.dynamicMcpServers = from.dynamicMcpServers
      record.customProvider = from.customProvider
      record.modelProvider = from.modelProvider
      record.followConfigPolicy = from.followConfigPolicy
      record.nativePolicy = from.nativePolicy
    }
    this.threads.set(id, record)
    return record
  }

  /** 沿父链查找线程所属的顶层父线程 ID，原生子代理随父线程权限模式变化生效。 */
  private rootThreadId(threadId: string): string {
    let current = threadId
    for (let depth = 0; depth < 16; depth++) {
      const parent = this.parents.get(current)
      if (!parent) break
      current = parent
    }
    return current
  }

  /** 解析线程当前生效的权限模式；原生子代理始终继承其根会话的最新模式。 */
  private effectiveMode(threadId: string): ModeId {
    const rootId = this.rootThreadId(threadId)
    return (this.threads.get(rootId) ?? this.threads.get(threadId))?.settings.mode ?? DEFAULT_MODE
  }

  /** 返回挂在指定父线程下的所有已发现原生子代理线程 ID。 */
  private descendantsOf(rootId: string): string[] {
    const children: string[] = []
    for (const childId of this.parents.keys()) {
      let current: string | undefined = childId
      for (let depth = 0; depth < 16 && current; depth++) {
        const parent = this.parents.get(current)
        if (!parent) break
        if (parent === rootId) {
          children.push(childId)
          break
        }
        current = parent
      }
    }
    return children
  }

  /** 判断线程或其任一原生子代理当前是否存在正等待用户回答的审批请求。 */
  private hasOpenApprovals(rootId: string): boolean {
    if ((this.openApprovals.get(rootId) ?? 0) > 0) return true
    return this.descendantsOf(rootId).some((childId) => (this.openApprovals.get(childId) ?? 0) > 0)
  }

  /**
   * Resolves the wire `approvalPolicy` sent to Codex for `record`. Codex only auto-approves MCP
   * tool calls under `approvalPolicy: 'never'` when the thread's effective sandbox has full disk
   * write access; whenever the sandbox is constrained or a running turn is still locked to a
   * non-`dangerFullAccess` sandbox, fall back to `'on-request'` so Codex routes MCP approvals to
   * Kettu's Full-access auto-approver instead of failing with
   * "MCP tool call requires approval, but approval policy is never".
   */
  private approvalPolicyFor(
    record: ThreadRecord,
    mode: { approvalPolicy: AskForApproval },
    forSettingsUpdate: boolean,
  ): AskForApproval {
    if (mode.approvalPolicy !== 'never') return mode.approvalPolicy
    if (record.sandboxConstrained) return 'on-request'
    if (
      forSettingsUpdate &&
      record.activeTurnSandbox !== null &&
      record.activeTurnSandbox !== 'dangerFullAccess'
    ) {
      return 'on-request'
    }
    return 'never'
  }

  /**
   * Tracks whether Codex downgraded the thread's effective sandbox away from `dangerFullAccess`
   * while leaving `approvalPolicy` on `'never'`, and immediately reconciles the thread to
   * `'on-request'` so MCP tool calls route through Kettu's Full-access handler instead of failing.
   */
  private reconcileConstrainedSandbox(
    record: ThreadRecord,
    approvalPolicy: AskForApproval | null | undefined,
    sandbox: SandboxPolicy | null | undefined,
  ): void {
    if (record.hidden) return
    if (sandbox?.type === 'dangerFullAccess' || sandbox?.type === 'externalSandbox') {
      record.sandboxConstrained = false
      return
    }
    if (approvalPolicy === 'never' && sandbox) {
      record.sandboxConstrained = true
      if (record.settings.mode === 'agent-full-access' && !this.isClosed) {
        void this.syncModeSettings(record)
      }
    }
  }

  /** Pushes updated model settings to Codex app-server without changing permission mode policy. */
  private async syncThreadSettings(record: ThreadRecord): Promise<void> {
    try {
      await this.call('thread/settings/update', this.settingsParams(record, true))
    } catch (error) {
      if (this.isClosed) throw error
      this.hooks.log(
        'warn',
        `Could not update Codex thread settings for ${record.id}: ${(error as Error).message}`,
      )
    }
  }

  /** Pushes updated permission settings to Codex app-server and any discovered native subagents. */
  private async syncModeSettings(record: ThreadRecord): Promise<void> {
    const mode = modeOf(record.settings.mode) ?? modeOf(DEFAULT_MODE)!
    const midTurnRestrictedUpgrade =
      mode.approvalPolicy === 'never' &&
      !record.sandboxConstrained &&
      record.activeTurnSandbox !== null &&
      record.activeTurnSandbox !== 'dangerFullAccess'
    record.deferredModeSync = midTurnRestrictedUpgrade
    const approvalPolicy = this.approvalPolicyFor(record, mode, true)
    try {
      await this.call('thread/settings/update', this.settingsParams(record, true))
    } catch (error) {
      if (this.isClosed) throw error
      this.hooks.log(
        'warn',
        `Could not update Codex thread settings for ${record.id}: ${(error as Error).message}`,
      )
    }
    for (const childId of this.descendantsOf(record.id)) {
      const child = this.threads.get(childId)
      if (child) {
        child.followConfigPolicy = false
        child.settings = { ...child.settings, mode: record.settings.mode }
      }
      if (this.isClosed) break
      await this.call('thread/settings/update', {
        threadId: childId,
        approvalPolicy,
        approvalsReviewer: mode.approvalsReviewer,
        sandboxPolicy: sandboxPolicyFor(mode, record.additionalDirectories),
      }).catch((error: unknown) => {
        if (!this.isClosed) {
          this.hooks.log(
            'warn',
            `Could not update Codex subagent settings for ${childId}: ${(error as Error).message}`,
          )
        }
      })
    }
  }

  private thread(id: string): ThreadRecord {
    const record = this.threads.get(id)
    if (record) return record
    const parent = this.parents.get(id)
    if (parent) return this.child(id, parent)
    const created = threadRecord(id, UNKNOWN_SETTINGS, {
      cwd: null,
      hidden: false,
      known: false,
      prompted: true,
      mapper: new ThreadMapper({ codexHome: this.codexHome, cwd: null }, (childId) =>
        this.subagentTitles.has(childId),
      ),
    })
    this.threads.set(id, created)
    return created
  }

  private codexSuggestionOf(threadId: string): CodexSuggestionState {
    let state = this.suggestions.get(threadId)
    if (!state) {
      state = {
        stripper: new SuggestionMarkerStripper(),
        itemId: null,
        pendingMarker: null,
        hadReplyText: false,
      }
      this.suggestions.set(threadId, state)
    }
    return state
  }

  private resetCodexSuggestion(threadId: string): void {
    const state = this.suggestions.get(threadId)
    if (!state) return
    state.stripper.reset()
    state.itemId = null
    state.pendingMarker = null
    state.hadReplyText = false
  }

  private emitStrippedAgentDelta(
    threadId: string,
    target: SessionTarget,
    itemId: string,
    text: string,
  ): void {
    if (text === '') return
    const record = this.thread(threadId)
    const mapped = record.mapper.notification(
      'item/agentMessage/delta',
      { threadId, itemId, delta: text },
      target.context(),
    )
    if (mapped) target.apply(mapped)
  }

  /** Flushes held text before a non-text item or turn boundary without leaking markers. */
  private flushCodexSuggestionBoundary(
    threadId: string,
    target: SessionTarget | undefined,
    keepPending: boolean,
  ): void {
    const state = this.suggestions.get(threadId)
    if (!state) return
    const itemId = state.itemId
    const { text, marker } = state.stripper.flushBoundary()
    state.itemId = null
    if (text !== '' && target && itemId !== null) {
      this.emitStrippedAgentDelta(threadId, target, itemId, text)
    }
    if (!keepPending) {
      state.pendingMarker = null
    } else if (marker !== null && !target?.context().replaying) {
      state.pendingMarker = marker
    }
  }

  /** Finalizes held text at turn end, cancellation/error, or replay/subagent completion. */
  private finishCodexSuggestion(
    record: ThreadRecord,
    target: SessionTarget | undefined,
    mode: 'end' | 'abort' | 'replay',
  ): { text: string | null; status: MarkerSuggestStatus } | undefined {
    const state = this.suggestions.get(record.id)
    if (!state) return undefined
    const itemId = state.itemId
    const result = state.stripper.finish(mode)
    state.itemId = null
    if (result.text !== '' && target && itemId !== null) {
      this.emitStrippedAgentDelta(record.id, target, itemId, result.text)
    }
    const pending = state.pendingMarker
    const hadReplyText = state.hadReplyText
    state.pendingMarker = null
    state.hadReplyText = false
    if (mode !== 'end' || record.hidden || this.parents.has(record.id)) return undefined
    if (!hadReplyText) return undefined
    if (result.status === 'hit') return { text: result.suggestion, status: 'hit' }
    if (result.status === 'malformed') return { text: null, status: 'malformed' }
    if (pending !== null) return { text: pending.suggestion, status: pending.status }
    return { text: null, status: 'miss' }
  }

  private toTarget(threadId: string, target: SessionTarget, { method, params }: Delivery): void {
    const record = this.thread(threadId)
    const p = (params ?? {}) as Record<string, unknown>
    if (method === 'item/agentMessage/delta') {
      const itemId = typeof p.itemId === 'string' ? p.itemId : null
      const delta = typeof p.delta === 'string' ? p.delta : ''
      if (itemId !== null) {
        const replaying = target.context().replaying
        const state = this.codexSuggestionOf(threadId)
        if (state.itemId !== null && state.itemId !== itemId) {
          this.flushCodexSuggestionBoundary(threadId, target, !replaying)
        }
        state.itemId = itemId
        if (!replaying && delta !== '') state.hadReplyText = true
        const clean = state.stripper.push(delta)
        if (clean === '') return
        if (!replaying && clean.trim() !== '') state.pendingMarker = null
        const mapped = record.mapper.notification(method, { ...p, delta: clean }, target.context())
        if (mapped) target.apply(mapped)
        return
      }
    }
    if (method === 'item/started') {
      const item = p.item as ThreadItem | undefined
      if (item?.type === 'agentMessage' && !isAsyncQuestion(item)) {
        const replaying = target.context().replaying
        const state = this.codexSuggestionOf(threadId)
        if (state.itemId !== null && state.itemId !== item.id) {
          this.flushCodexSuggestionBoundary(threadId, target, !replaying)
        }
        state.itemId = item.id
        if (item.text !== '') {
          if (!replaying) state.hadReplyText = true
          const clean = state.stripper.push(item.text)
          if (!replaying && clean.trim() !== '') state.pendingMarker = null
          const mapped = record.mapper.notification(
            method,
            { ...p, item: { ...item, text: clean } },
            target.context(),
          )
          if (mapped) target.apply(mapped)
          return
        }
      } else if (item && item.type !== 'reasoning') {
        this.flushCodexSuggestionBoundary(threadId, target, !target.context().replaying)
      }
    } else if (method === 'item/completed') {
      const item = p.item as ThreadItem | undefined
      if (item?.type === 'agentMessage' && !isAsyncQuestion(item)) {
        const replaying = target.context().replaying
        const cancelling =
          !replaying &&
          (record.prompting?.cancel === true || record.prompting?.interruptedTurnId !== null)
        const state = this.codexSuggestionOf(threadId)
        let streamedMarker: MarkerOutcome | null = null
        if (state.itemId !== null && state.itemId !== item.id) {
          this.flushCodexSuggestionBoundary(threadId, target, !replaying)
        }
        if (state.itemId === item.id) {
          if (cancelling) {
            const aborted = state.stripper.finish('abort')
            state.itemId = null
            if (aborted.text !== '') {
              this.emitStrippedAgentDelta(threadId, target, item.id, aborted.text)
            }
          } else {
            const flushed = state.stripper.flushBoundary()
            state.itemId = null
            streamedMarker = flushed.marker
            if (flushed.text !== '') {
              this.emitStrippedAgentDelta(threadId, target, item.id, flushed.text)
              if (!replaying && flushed.text.trim() !== '') state.pendingMarker = null
            }
          }
        }
        let cleanText = ''
        let strippedOutcome: MarkerOutcome | null = null
        if (item.text !== '') {
          if (cancelling) {
            const abortStripper = new SuggestionMarkerStripper()
            cleanText = abortStripper.push(item.text) + abortStripper.finish('abort').text
          } else {
            const stripped = stripSuggestionMarker(item.text)
            cleanText = stripped.text
            if (
              stripped.status === 'hit' ||
              stripped.status === 'malformed' ||
              stripped.text !== item.text
            ) {
              strippedOutcome = { status: stripped.status, suggestion: stripped.suggestion }
            }
          }
        }
        if (!replaying && !cancelling) {
          if (item.text !== '') state.hadReplyText = true
          if (cleanText.trim() !== '' && streamedMarker === null) {
            state.pendingMarker = null
          }
          const completedMarker = streamedMarker ?? strippedOutcome
          if (completedMarker !== null) state.pendingMarker = completedMarker
        }
        const mapped = record.mapper.notification(
          method,
          { ...p, item: { ...item, text: cleanText } },
          target.context(),
        )
        if (mapped) target.apply(mapped)
        return
      }
      if (item && item.type !== 'reasoning') {
        this.flushCodexSuggestionBoundary(threadId, target, !target.context().replaying)
      }
    } else if (method === 'item/plan/delta' || method === 'turn/plan/updated') {
      this.flushCodexSuggestionBoundary(threadId, target, !target.context().replaying)
    }
    const mapped = record.mapper.notification(method, params, target.context())
    if (mapped) target.apply(mapped)
    else this.hooks.ignored(threadId, `notification ${method}`)
  }

  private enqueuePending(threadId: string, item: PendingItem): void {
    if (this.isClosed) return
    if (this.unregistered.has(threadId)) {
      this.hooks.ignored(threadId, 'update for a session Kettu closed')
      return
    }
    const now = Date.now()
    for (const [id, entry] of this.pending) {
      if (now - entry.at > PENDING_TTL_MS) {
        this.pending.delete(id)
        this.hooks.ignored(id, `${entry.items.length} updates for a session Kettu does not have`)
      }
    }
    let entry = this.pending.get(threadId)
    if (!entry) {
      if (this.pending.size >= PENDING_THREADS) {
        this.hooks.ignored(threadId, 'update for an unknown session')
        return
      }
      entry = { at: now, items: [] }
      this.pending.set(threadId, entry)
    }
    if (entry.items.length < PENDING_UPDATES) entry.items.push(item)
  }

  private deliver(threadId: string, delivery: Delivery): void {
    const collector = this.collectors.get(threadId)
    if (collector) {
      collector(delivery)
      return
    }
    const target = this.targets.get(threadId)
    if (target) {
      this.toTarget(threadId, target, delivery)
      return
    }
    this.enqueuePending(threadId, { kind: 'notification', delivery })
  }

  /** Effects for the session a subagent runs under, which Kettu keeps the subagent's state on. */
  private toParent(childId: string, effects: MapperEffect[]): void {
    if (effects.length === 0) return
    const parent = this.parents.get(childId)
    if (!parent) return
    const target = this.targets.get(parent)
    if (target) {
      target.apply({ patches: [], effects } satisfies MapperOutput)
      return
    }
    this.enqueuePending(parent, { kind: 'effects', effects })
  }

  private recordConfigWarning(warning: ConfigWarningNotification): void {
    const summaryKey = warning.summary.trim()
    if (summaryKey) {
      this.recentConfigWarnings.delete(summaryKey)
      this.recentConfigWarnings.set(summaryKey, warning)
      if (this.recentConfigWarnings.size > RECENT_CONFIG_WARNINGS) {
        this.recentConfigWarnings.delete(this.recentConfigWarnings.keys().next().value!)
      }
    }
    // Keep startup parse/load config warnings that carry a concrete path so newly opened sessions
    // surface them even when Codex does not repeat them as per-thread `warning` notifications.
    if (this.threads.size === 0 && warning.path && (warning.range || warning.details)) {
      const key = configWarningDedupeKey(warning)
      if (
        !this.startupConfigWarnings.has(key) &&
        this.startupConfigWarnings.size < STARTUP_CONFIG_WARNINGS
      ) {
        this.startupConfigWarnings.set(key, warning)
      }
    }
  }

  private onNotification(method: string, params: unknown): void {
    const root = this.replayRoot(method, (params ?? {}) as Record<string, unknown>)
    const handle = (): void => this.handleNotification(method, params)
    if (root && this.gate.keep(root, handle, CONVERSATION.test(method))) return
    handle()
  }

  /** The session whose replay a notification waits for; null for one that never waits. */
  private replayRoot(method: string, p: Record<string, unknown>): string | null {
    // The withdrawal of a request reaches it wherever it waits, and an account is no session's.
    if (method === 'serverRequest/resolved' || method.startsWith('account/')) return null
    if (method === 'thread/started') {
      const parent = p.thread ? subagentParentId(p.thread as Thread) : null
      return parent ? this.topOf(parent) : null
    }
    return typeof p.threadId === 'string' ? this.topOf(p.threadId) : null
  }

  /** The thread at the top of the subagents a thread belongs to, or itself. */
  private topOf(threadId: string): string {
    const seen = new Set<string>()
    let current = threadId
    while (!seen.has(current)) {
      seen.add(current)
      current = this.parents.get(current) ?? current
    }
    return current
  }

  private handleNotification(method: string, params: unknown): void {
    const p = (params ?? {}) as Record<string, unknown>
    switch (method) {
      case 'serverRequest/resolved':
        this.rpc.withdraw(p.requestId as RequestId)
        return
      case 'account/updated':
        this.initialAccountRead = null
        this.limitPlanOverride = null
        this.tokenRefreshAttemptedKey = null
        void this.refreshAccount()
        this.modelsReadAt = null
        void this.readModels({ force: true })
        return
      case 'account/rateLimits/updated':
        this.pushLimits(
          p.rateLimits as RateLimitSnapshot,
          typeof p.threadId === 'string' ? p.threadId : null,
        )
        return
      case 'thread/started':
        this.threadStarted(p.thread as Thread)
        return
      case 'skills/changed':
        for (const id of this.targets.keys()) void this.publishCommands(id)
        return
      case 'mcpServer/startupStatus/updated':
        this.startup.record(params as McpServerStartupNotification)
        return
      case 'error':
        this.turnError(p)
        return
      case 'deprecationNotice':
        this.hooks.log('warn', `Codex: ${String(p.summary ?? p.message ?? method)}`)
        return
      case 'configWarning': {
        const parsed = parseConfigWarningNotification(p)
        const pathNote = parsed?.path ? ` (${parsed.path})` : ''
        this.hooks.log('warn', `Codex: ${String(p.summary ?? p.message ?? method)}${pathNote}`)
        if (!parsed) return
        if (parsed.threadId) {
          this.deliver(parsed.threadId, { method: 'configWarning', params: parsed })
          return
        }
        this.recordConfigWarning(parsed)
        return
      }
    }
    const threadId = typeof p.threadId === 'string' ? p.threadId : null
    if (!threadId) {
      if (!QUIET.has(method)) this.hooks.ignored(null, `notification ${method}`)
      return
    }
    switch (method) {
      case 'turn/started':
        this.turnStarted(threadId, p.turn as Turn)
        break
      case 'thread/tokenUsage/updated':
        this.countTokens(threadId, p)
        break
      case 'thread/status/changed':
        this.activeThreads.note(threadId, p.status as ThreadStatus)
        this.threads
          .get(threadId)
          ?.watch?.((p.status as ThreadStatus).type === 'active' ? 'active' : 'inactive')
        break
      case 'thread/settings/updated': {
        const settings = (p.threadSettings ?? null) as {
          approvalPolicy?: AskForApproval | null
          approvalsReviewer?: ApprovalsReviewer | null
          sandboxPolicy?: SandboxPolicy | null
        } | null
        const rec = this.threads.get(threadId)
        if (rec && settings) {
          if (rec.nativePolicy) {
            rec.nativePolicy = {
              approvalPolicy: settings.approvalPolicy ?? rec.nativePolicy.approvalPolicy,
              approvalsReviewer: settings.approvalsReviewer ?? rec.nativePolicy.approvalsReviewer,
              sandbox: settings.sandboxPolicy ?? rec.nativePolicy.sandbox,
            }
            if (rec.followConfigPolicy) {
              const nextMode = modeFromPolicy(rec.nativePolicy)
              if (nextMode !== rec.settings.mode) {
                rec.settings = { ...rec.settings, mode: nextMode }
                this.publishConfig(rec, this.knownModels)
              }
            }
          }
          this.reconcileConstrainedSandbox(rec, settings.approvalPolicy, settings.sandboxPolicy)
        }
        break
      }
      case 'thread/closed':
        for (const done of [...(this.closedWaiters.get(threadId) ?? [])]) done()
        break
      case 'thread/name/updated': {
        if (p.threadName === undefined) return
        if (typeof p.threadName === 'string') {
          if (this.consumeSyncedThreadName(threadId, p.threadName)) return
          if (isReservedCodexTitle(p.threadName)) return
        }
        const renamed = normalizeSubagentTitle(
          typeof p.threadName === 'string' ? p.threadName : null,
        )
        if (renamed && this.parents.has(threadId)) {
          this.noteFormalSubagentTitle(threadId, renamed)
        }
        break
      }
      case 'item/started':
      case 'item/completed': {
        const item = p.item as ThreadItem
        for (const child of childThreads(item, threadId)) {
          this.learnChild(child, threadId)
        }
        if (method === 'item/completed' && item.type === 'plan')
          this.thread(threadId).plan = item.id
        break
      }
    }
    if (!QUIET.has(method)) {
      if (method === 'warning' && typeof p.message === 'string') {
        if (
          isOmittedServiceTierWarningMessage(p.message) ||
          (isMissingModelMetadataWarningMessage(p.message) && this.isCustomProviderThread(threadId))
        ) {
          this.hooks.log('info', `Codex: ${p.message.trim()}`)
        } else {
          const matched = this.recentConfigWarnings.get(p.message.trim())
          if (matched) {
            this.deliver(threadId, {
              method: 'configWarning',
              params: { ...matched, summary: p.message },
            })
          } else {
            this.deliver(threadId, { method, params })
          }
        }
      } else {
        this.deliver(threadId, { method, params })
      }
    }
    if (method === 'item/started' || method === 'item/completed') {
      const item = p.item as ThreadItem
      if (item.type === 'contextCompaction') {
        const record = this.threads.get(threadId)
        if (record) record.calibratedContextTokens = null
      }
      if (isAsyncQuestion(item)) void this.askAsync(threadId, item)
      if (method === 'item/completed' && isToolResultItem(item)) {
        this.scheduleContextSync(threadId)
      }
    }
    if (method === 'thread/tokenUsage/updated') {
      const usage = p.tokenUsage as ThreadTokenUsage | undefined
      this.checkWindow(threadId, usage?.modelContextWindow)
      const last = usage?.last
      if (last && (last.inputTokens > 0 || last.outputTokens > 0)) {
        this.scheduleContextSync(threadId)
      }
    }
    if (method === 'turn/completed') {
      this.turnCompleted(threadId, p.turn as Turn)
      this.scheduleContextSync(threadId)
    }
  }

  private checkWindow(threadId: string, reported: number | null | undefined): void {
    const entry = this.windows.notice(threadId, reported)
    const target = entry && this.targets.get(threadId)
    if (!target || isEntryOccupied(target.context(), entry.id)) return
    target.apply({ patches: [{ op: 'entry.add', entry }], effects: [] })
  }

  private isCustomProviderThread(threadId: string): boolean {
    const record = this.threads.get(threadId)
    if (record?.customProvider || isCustomModelProvider(record?.modelProvider)) return true
    const root = this.rootThreadId(threadId)
    if (root !== threadId) {
      const rootRecord = this.threads.get(root)
      if (rootRecord?.customProvider || isCustomModelProvider(rootRecord?.modelProvider)) {
        return true
      }
    }
    return false
  }

  private hasActiveTurn(record: ThreadRecord): boolean {
    return (
      record.running !== null ||
      record.prompting !== null ||
      record.agentTurnId !== null ||
      record.sampling > 0
    )
  }

  /**
   * Ignores live `account/rateLimits/updated` pushes that may originate from a third-party Model
   * API provider (whose response headers can carry upstream rate-limit values) so they never
   * overwrite the official ChatGPT account's plan, balances, credits, or plan limits.
   */
  private shouldIgnoreLiveLimits(notificationThreadId: string | null): boolean {
    if (notificationThreadId !== null) {
      return this.isCustomProviderThread(notificationThreadId)
    }
    const active = [...this.threads.values()].filter((record) => this.hasActiveTurn(record))
    if (active.length > 0) {
      return active.some((record) => this.isCustomProviderThread(record.id))
    }
    if (this.targets.size > 0) {
      return [...this.targets.keys()].every((id) => this.isCustomProviderThread(id))
    }
    if (this.threads.size > 0) {
      return [...this.threads.values()].every((record) => this.isCustomProviderThread(record.id))
    }
    return false
  }

  private isDynamicMcpServer(threadId: string, serverName: string): boolean {
    if (this.threads.get(threadId)?.dynamicMcpServers.has(serverName)) return true
    const root = this.rootThreadId(threadId)
    return root !== threadId && this.threads.get(root)?.dynamicMcpServers.has(serverName) === true
  }

  /**
   * Asks the user a question Codex does not wait for, and sends the answer into the running turn,
   * or as a turn of its own once none runs, as Codex's own client does.
   */
  private async askAsync(threadId: string, item: AsyncQuestionItem): Promise<void> {
    const record = this.thread(threadId)
    const target = this.targets.get(threadId)
    if (!target || this.isClosed || record.asked.has(item.id)) return
    record.asked.add(item.id)
    const approval = asyncQuestionApproval(item, record.mapper, target.context())
    let answer: PermissionAnswer
    try {
      // Nothing of Codex's waits on the answer; the host settles the request when it must.
      const request = this.activeThreads.mark(threadId, record.running, approval.request)
      answer = await target.requestPermission(request, new AbortController().signal)
    } catch {
      return
    }
    const reply = approval.reply(answer)
    if (reply !== null) target.send(reply, { approval: true, now: true })
  }

  private threadStarted(thread: Thread | undefined): void {
    const parentId = thread ? subagentParentId(thread) : null
    if (!thread || !parentId || parentId === thread.id) return
    this.learnChild(thread.id, parentId)
    if (thread.model?.trim()) {
      this.thread(thread.id).settings.model = thread.model.trim()
    }
    const title = subagentTitle(thread)
    if (title) this.noteFormalSubagentTitle(thread.id, title, parentId)
    this.toParent(thread.id, [
      {
        kind: 'subagent',
        sessionId: thread.id,
        canCancel: true,
        ...(title ? { title } : {}),
      },
    ])
  }

  private turnStarted(threadId: string, turn: Turn): void {
    const record = this.thread(threadId)
    const rootTurnId = turn.rootTurnId ?? turn.id
    if (record.abandonedTurnIds.has(rootTurnId) || record.abandonedTurnIds.has(turn.id)) return
    if (record.running === null && (turn.rootTurnId === undefined || turn.rootTurnId === turn.id)) {
      this.resetCodexSuggestion(threadId)
    }
    record.running = { id: turn.id, usage: null, error: null }
    record.lastCompletedTurnId = null
    record.plan = null
    this.clearPlanProposeTimer(record)
    const prompting = record.prompting
    if (prompting) {
      if (prompting.turnId === null) {
        // The turn a review runs in has the one it started as its root, which is the one that ends.
        prompting.turnId = rootTurnId
        if (prompting.cancel) this.dispatchDeferredInterrupt(record, prompting, rootTurnId)
      }
    } else if (
      !record.hidden &&
      !this.parents.has(threadId) &&
      !this.collectors.has(threadId) &&
      record.agentTurnId === null
    ) {
      // Autonomous turn started by Codex on a live main thread (for example, `/goal` continuation).
      const target = this.targets.get(threadId)
      if (target) {
        record.agentTurnId = turn.rootTurnId ?? turn.id
        target.apply({ patches: [], effects: [{ kind: 'agentTurn', phase: 'started' }] })
      }
    }
    record.watch?.('turn')
    if (this.parents.has(threadId)) this.toParent(threadId, [childTurnEffect(threadId, null, null)])
  }

  private countTokens(threadId: string, params: Record<string, unknown>): void {
    const record = this.threads.get(threadId)
    const usage = params.tokenUsage as ThreadTokenUsage | undefined
    const counted = record?.usage?.total
    if (record && usage?.total) record.usage = usage
    const running = record?.running
    const last = usage?.last
    if (!running || !last || (params.turnId && params.turnId !== running.id)) return
    // Codex reports a compaction with a total but no input or output, and leaves it out of its own.
    if (last.inputTokens === 0 && last.outputTokens === 0) return
    // Codex may report a request again; the thread's total only moves with a new one.
    if (counted && usage.total && sameUsage(counted, usage.total)) return
    running.usage = addUsage(running.usage, last)
  }

  private effectiveCodexHome(): string | null {
    if (this.codexHome) return this.codexHome
    const fromEnv = this.launch?.env.CODEX_HOME?.trim()
    return fromEnv ? fromEnv : null
  }

  private scheduleContextSync(threadId: string): void {
    const record = this.threads.get(threadId)
    if (!record || record.hidden || this.isClosed) return
    if (!record.rolloutPath && !this.effectiveCodexHome()) return
    if (record.contextSyncInFlight) {
      record.contextSyncQueued = true
      return
    }
    void this.syncContextUsage(record)
  }

  private async syncContextUsage(record: ThreadRecord): Promise<void> {
    if (record.hidden || this.isClosed) return
    const codexHome = this.effectiveCodexHome()
    if (!record.rolloutPath && !codexHome) return
    if (record.contextSyncInFlight) {
      record.contextSyncQueued = true
      return
    }
    record.contextSyncInFlight = true
    try {
      do {
        record.contextSyncQueued = false
        const snapshot = await record.contextTracker.sync({
          codexHome,
          threadId: record.id,
          filePath: record.rolloutPath,
        })
        if (this.isClosed || this.threads.get(record.id) !== record) return
        const liveLast = record.usage?.last
        const liveLastTotal =
          liveLast && (liveLast.inputTokens > 0 || liveLast.outputTokens > 0)
            ? liveLast.totalTokens
            : null
        const calibrated = resolveCodexActiveContextTokens(snapshot, liveLastTotal)
        record.calibratedContextTokens = calibrated
        if (calibrated === null) continue
        const target = this.targets.get(record.id)
        if (!target) continue
        const currentUsage = target.context().thread.session.usage
        if (currentUsage?.pending) continue
        const size =
          currentUsage?.size ||
          record.usage?.modelContextWindow ||
          snapshot?.modelContextWindow ||
          0
        if (size <= 0) continue
        if (!currentUsage || currentUsage.used !== calibrated || currentUsage.size !== size) {
          target.apply({
            patches: [
              {
                op: 'session.update',
                changes: {
                  usage: {
                    used: calibrated,
                    size,
                    cost: currentUsage?.cost ?? null,
                    tokens: currentUsage?.tokens ?? null,
                    ...(currentUsage?.cache ? { cache: currentUsage.cache } : {}),
                  },
                },
              },
            ],
            effects: [],
          })
        }
      } while (record.contextSyncQueued && !this.isClosed && this.threads.get(record.id) === record)
    } catch (error: unknown) {
      if (!this.isClosed) {
        this.hooks.log(
          'warn',
          `Could not calibrate Codex context usage for ${record.id}: ${(error as Error).message}`,
        )
      }
    } finally {
      record.contextSyncInFlight = false
    }
  }

  private turnError(params: Record<string, unknown>): void {
    const threadId = typeof params.threadId === 'string' ? params.threadId : null
    const running = threadId ? this.threads.get(threadId)?.running : null
    if (!threadId || !running || (params.turnId && params.turnId !== running.id)) return
    const error = params.error as TurnError
    const signIn = isSignInError(error, !this.isCustomProviderThread(threadId))
    if (params.willRetry !== true || signIn) {
      running.error = error
      return
    }
    running.error = null
    const target = this.targets.get(threadId)
    target?.apply({ patches: [], effects: [streamRetryEffect(error, target.context().now)] })
  }

  private turnCompleted(threadId: string, turn: Turn): void {
    const record = this.thread(threadId)
    if (record.abandonedTurnIds.delete(turn.id)) {
      if (record.running?.id === turn.id) record.running = null
      return
    }
    const running = record.running?.id === turn.id ? record.running : null
    record.running = null
    record.activeTurnSandbox = null
    record.lastCompletedTurnId = turn.status === 'completed' && turn.id ? turn.id : null
    if (record.deferredModeSync) {
      record.deferredModeSync = false
      if (!this.isClosed && !record.hidden && record.settings.mode === 'agent-full-access') {
        void this.syncModeSettings(record)
      }
    }
    const usage = running?.usage ?? null
    const tokens = usage ? totals(usage) : null
    const ownSignIn = !this.isCustomProviderThread(threadId)
    // The turn's own error may only say that the retries ran out.
    const said = running?.error ?? null
    const failure = isSignInError(said, ownSignIn) ? said : (turn.error ?? said)
    if (this.parents.has(threadId)) {
      const childModel =
        record.settings.model ||
        this.threads.get(this.parents.get(threadId)!)?.settings.model ||
        null
      this.toParent(threadId, [childTurnEffect(threadId, turn, tokens, childModel)])
    }
    const plan = record.plan
    record.plan = null
    const prompting = record.prompting
    const matchesPrompt =
      prompting !== null && (prompting.turnId === null || prompting.turnId === turn.id)
    const matchesAgentTurn =
      !matchesPrompt && record.agentTurnId !== null && record.agentTurnId === turn.id
    const finishMode: 'end' | 'abort' = turn.status === 'completed' ? 'end' : 'abort'
    if (!matchesPrompt && !matchesAgentTurn) {
      if (this.parents.has(threadId)) {
        this.finishCodexSuggestion(record, this.targets.get(threadId), finishMode)
      }
      return
    }
    const markerSuggestion = this.finishCodexSuggestion(
      record,
      this.targets.get(threadId),
      finishMode,
    )
    const result: PromptResult = {
      stopReason: turn.status === 'interrupted' ? 'cancelled' : 'end_turn',
      tokens,
      models: tokens && record.settings.model ? [{ model: record.settings.model, tokens }] : [],
      ...(turn.id ? { turnId: turn.id } : {}),
      ...(markerSuggestion ? { markerSuggestion } : {}),
    }
    const userCancelled =
      matchesPrompt && (prompting.cancel || prompting.interruptedTurnId !== null)
    if (matchesPrompt) {
      record.prompting = null
      if (turn.status === 'failed') {
        prompting.reject(this.turnFailure(failure, ownSignIn))
        return
      }
      prompting.resolve(result)
    } else {
      record.agentTurnId = null
      const target = this.targets.get(threadId)
      if (target) {
        const effect: MapperEffect =
          turn.status === 'failed'
            ? {
                kind: 'agentTurn',
                phase: 'failed',
                error: this.turnFailure(failure, ownSignIn),
              }
            : { kind: 'agentTurn', phase: 'ended', result }
        target.apply({ patches: [], effects: [effect] })
      }
    }
    if (
      plan &&
      !userCancelled &&
      turn.status === 'completed' &&
      record.settings.collaboration === 'plan'
    ) {
      // The host ends the turn, and with it the turn's requests, once the prompt has answered.
      this.clearPlanProposeTimer(record)
      record.planProposeTimer = setTimeout(() => {
        record.planProposeTimer = null
        void this.proposePlan(record, plan)
      }, 0)
    }
  }

  /**
   * Asks the user about the plan a turn in plan mode proposed: implement it, which leaves plan mode
   * and starts a turn that carries it out, or keep planning, with a note sent as the next message.
   */
  private async proposePlan(record: ThreadRecord, itemId: string): Promise<void> {
    const target = this.targets.get(record.id)
    // A turn that started meanwhile means the user went on without answering.
    if (!target || this.isClosed || record.prompting || record.running || record.agentTurnId) return
    const ctx = target.context()
    const entryId = findToolEntryId(ctx, itemId)
    const entry = entryId ? ctx.thread.byId[entryId] : undefined
    if (!entryId || entry?.kind !== 'tool') return
    const mode = t(`codex.mode.${record.settings.mode}.name`)
    const options: PermissionOption[] = [
      {
        id: PLAN_OPTION.implement,
        name: t('codex.plan.implement'),
        description: t('codex.plan.implementDescription', { mode }),
        kind: 'allow_once',
        preferred: true,
      },
      {
        id: PLAN_OPTION.keepPlanning,
        name: t('codex.plan.keepPlanning'),
        kind: 'reject_once',
        note: true,
      },
    ]
    let answer: PermissionAnswer
    try {
      answer = await target.requestPermission(
        {
          toolCallId: itemId,
          toolEntryId: entryId,
          output: { patches: [], effects: [] },
          options,
          plan: planMarkdown(entry),
        },
        // Nothing of Codex's waits on the answer; the host settles the request when it must.
        new AbortController().signal,
      )
    } catch {
      return
    }
    const picked = optionAnswer(answer)
    if (picked === 'cancelled') return
    if (picked.optionId === PLAN_OPTION.implement) {
      await this.setCollaboration(record, 'default')
      target.send(IMPLEMENT_PLAN, { approval: true })
    } else if (picked.optionId === PLAN_OPTION.keepPlanning && picked.note) {
      target.send(picked.note)
    }
  }

  private turnFailure(error: TurnError | null, ownSignIn: boolean): AgentRequestError {
    const info = error?.codexErrorInfo ?? null
    const status = turnErrorStatus(error)
    const message = error?.message ?? t('codex.turnFailed')
    if (isSignInError(error, ownSignIn)) {
      return new AgentRequestError('auth_required', message)
    }
    return new AgentRequestError('agent_error', error?.additionalDetails ?? message, null, {
      codexErrorInfo: info,
      ...(typeof status === 'number' ? { status } : {}),
      message,
    })
  }

  private pushLimits(
    snapshot: RateLimitSnapshot | undefined,
    notificationThreadId: string | null = null,
  ): void {
    if (!snapshot) return
    if (this.shouldIgnoreLiveLimits(notificationThreadId)) return
    this.syncPlanFromLimits(snapshot.planType)
    const now = Date.now()
    const mapped = mapRateLimitsSnapshot(snapshot, now)
    if (mapped.balances.length > 0 || mapped.hasCreditsField) {
      this.hooks.balances?.(mapped.balances)
    }
    if (mapped.creditsUnavailable) {
      this.hooks.codexCredits?.('unavailable', now)
    } else if (mapped.creditsAvailable) {
      this.hooks.codexCredits?.('available', now)
    }
    if (mapped.limits.length === 0) return
    // The limits are the official account's, so route them only to an official session target.
    const officialTargets = [...this.targets.keys()].filter(
      (id) => !this.isCustomProviderThread(id),
    )
    const threadId =
      (notificationThreadId &&
      this.targets.has(notificationThreadId) &&
      !this.isCustomProviderThread(notificationThreadId)
        ? notificationThreadId
        : undefined) ??
      officialTargets.find((id) => {
        const record = this.threads.get(id)
        return record ? this.hasActiveTurn(record) : false
      }) ??
      officialTargets[0]
    const target = threadId ? this.targets.get(threadId) : undefined
    if (!target) return
    target.apply({
      patches: [],
      effects: mapped.limits.map((limit) => ({ kind: 'limit', limit })),
    })
  }

  // Requests from app-server.

  private async onRequest(
    method: string,
    params: unknown,
    id: RequestId,
    signal: AbortSignal,
  ): Promise<unknown> {
    const p = params as { threadId?: string }
    const threadId = typeof p?.threadId === 'string' ? p.threadId : null
    const replayed = threadId ? this.gate.released(this.topOf(threadId)) : null
    if (replayed) {
      await replayed
      signal.throwIfAborted()
    }
    const target = threadId ? this.targets.get(threadId) : undefined
    if (refusal(method) === null) throw methodNotFound(method)
    if (!target || !threadId) {
      // Never approve without the user: a request for an unknown session is declined.
      this.hooks.log('warn', `Codex request ${method} for unknown session ${threadId ?? ''}`)
      return refusal(method)
    }
    const record = this.thread(threadId)
    const ctx = target.context()
    let approval: Approval | null
    switch (method) {
      case 'item/commandExecution/requestApproval':
        approval = commandApproval(params as never, record.mapper, ctx)
        break
      case 'item/fileChange/requestApproval':
        approval = fileChangeApproval(params as never, record.mapper, ctx)
        break
      case 'item/permissions/requestApproval':
        approval = permissionsApproval(params as never, record.mapper, ctx)
        break
      case 'item/tool/requestUserInput':
        approval = userInputApproval(params as never, record.mapper, ctx)
        break
      default: {
        const serverName = (params as { serverName?: unknown })?.serverName
        const allowAlways =
          typeof serverName !== 'string' || !this.isDynamicMcpServer(threadId, serverName)
        approval = elicitationApproval(params as never, id, record.mapper, ctx, { allowAlways })
      }
    }
    if (!approval) {
      this.hooks.ignored(threadId, `${method} that Kettu cannot ask`)
      return refusal(method)
    }
    // Running turns may still hold a previously snapshotted approval policy; when the thread is in
    // Full access, auto-approve tool approvals (including Codex's mcp_tool_call elicitation
    // envelope) while always routing interactive questions and form/URL elicitations to the user.
    const isMcpToolApproval =
      method === 'mcpServer/elicitation/request' && isMcpToolCallApproval(params as never)
    const isToolApproval =
      method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval' ||
      method === 'item/permissions/requestApproval' ||
      isMcpToolApproval
    if (isToolApproval && this.effectiveMode(threadId) === 'agent-full-access') {
      const autoOption =
        method === 'item/permissions/requestApproval'
          ? (approval.request.options.find((o) => o.id === 'allow_permissions_session') ??
            approval.request.options.find(
              (o) => o.kind === 'allow_once' || o.kind === 'allow_always',
            ))
          : isMcpToolApproval
            ? (approval.request.options.find((o) => o.id === 'allow_session') ??
              approval.request.options.find((o) => o.id === 'allow_once') ??
              approval.request.options.find(
                (o) => o.kind === 'allow_once' || o.kind === 'allow_always',
              ))
            : (approval.request.options.find((o) => o.id === 'allow_once') ??
              approval.request.options.find(
                (o) => o.kind === 'allow_once' || o.kind === 'allow_always',
              ))
      if (autoOption) {
        // Respect PLUG-7: permission plugins may deny an approval before auto-allowing it.
        if (target.hasPermissionPlugins?.() && target.checkPermissionPlugin) {
          const denied = await target.checkPermissionPlugin(approval.request, signal)
          if (denied !== null) return approval.respond(optionAnswer(denied))
        }
        target.apply(approval.request.output)
        if (method === 'item/permissions/requestApproval' || isMcpToolApproval) {
          const settledOut: MapperOutput = { patches: [], effects: [] }
          record.mapper.tool(target.context(), settledOut, approval.request.toolCallId, {
            status: 'completed',
            permission: null,
            permissionResult: { optionId: autoOption.id, kind: autoOption.kind },
          })
          target.apply(settledOut)
        }
        return approval.respond({ optionId: autoOption.id })
      }
    }
    this.openApprovals.set(threadId, (this.openApprovals.get(threadId) ?? 0) + 1)
    let answer: PermissionAnswer
    try {
      const request = this.activeThreads.mark(threadId, record.running, approval.request)
      answer = await target.requestPermission(request, signal)
    } catch (error) {
      if (approval.settled) {
        const out: MapperOutput = { patches: [], effects: [] }
        const ctx = target.context()
        record.mapper.tool(ctx, out, approval.request.toolCallId, {
          status: approval.settled('cancelled'),
        })
        target.apply(out)
      }
      throw error
    } finally {
      const left = (this.openApprovals.get(threadId) ?? 1) - 1
      if (left > 0) this.openApprovals.set(threadId, left)
      else this.openApprovals.delete(threadId)
    }
    if (approval.settled) {
      const out: MapperOutput = { patches: [], effects: [] }
      const ctx = target.context()
      record.mapper.tool(ctx, out, approval.request.toolCallId, {
        status: approval.settled(answer),
      })
      target.apply(out)
    }
    if (answer !== 'cancelled' && 'answers' in answer && approval.answerQuestions) {
      return approval.answerQuestions(answer.answers)
    }
    if (answer !== 'cancelled' && 'values' in answer && approval.answerForm) {
      return approval.answerForm(answer.values)
    }
    return approval.respond(optionAnswer(answer))
  }

  // Turns.

  /** The session's settings as Codex takes them, for a turn or for the thread's next turns. */
  private settingsParams(record: ThreadRecord, forSettingsUpdate = false): Record<string, unknown> {
    const { settings } = record
    const mode = modeOf(settings.mode) ?? modeOf(DEFAULT_MODE)!
    const collaborationMode: CollaborationMode | null = settings.model
      ? {
          mode: settings.collaboration,
          settings: {
            model: settings.model,
            reasoning_effort: settings.effort,
            developer_instructions: null,
          },
        }
      : null
    const model = findModel(this.knownModels, settings.model)
    const serviceTier = serviceTierParam(settings, model)
    const permissionOverrides: Record<string, unknown> = record.followConfigPolicy
      ? (() => {
          const extraSandbox = record.nativePolicy
            ? sandboxPolicyWithAdditionalDirs(
                record.nativePolicy.sandbox,
                record.additionalDirectories,
              )
            : null
          return extraSandbox ? { sandboxPolicy: extraSandbox } : {}
        })()
      : {
          approvalPolicy: this.approvalPolicyFor(record, mode, forSettingsUpdate),
          approvalsReviewer: mode.approvalsReviewer,
          sandboxPolicy: sandboxPolicyFor(mode, record.additionalDirectories),
        }
    return {
      threadId: record.id,
      ...permissionOverrides,
      summary: 'auto',
      ...(settings.model ? { model: settings.model } : {}),
      ...(settings.effort ? { effort: settings.effort } : {}),
      // Omit serviceTier when the model advertises no speed tiers or does not support the chosen tier.
      ...(serviceTier !== undefined ? { serviceTier } : {}),
      ...(collaborationMode ? { collaborationMode } : {}),
    }
  }

  private turnParams(record: ThreadRecord, input: UserInput[]): Record<string, unknown> {
    return { ...this.settingsParams(record, false), input }
  }

  async prompt(
    sessionId: string,
    prompt: readonly PromptBlock[],
    sent?: (ref: string) => void,
    options?: PromptOptions,
  ): Promise<PromptResult> {
    const record = this.thread(sessionId)
    if (record.prompting || record.command) {
      throw new AgentRequestError('agent_error', t('agentRun.turnRunning'))
    }
    const command = options?.interSession ? null : parseCommand(prompt)
    if (command) return this.runCommand(record, command, prompt, sent, options)
    return this.promptTurn(record, prompt, sent, options)
  }

  private promptTurn(
    record: ThreadRecord,
    prompt: readonly PromptBlock[],
    sent?: (ref: string) => void,
    options?: PromptOptions,
    beforeTurn?: (models: readonly Model[]) => void,
  ): Promise<PromptResult> {
    return this.runTurn(record, async (prompting) => {
      const models = await this.listModels()
      if (this.cancelPendingTurn(record, prompting)) return null
      beforeTurn?.(models)
      const mode = modeOf(record.settings.mode) ?? modeOf(DEFAULT_MODE)!
      const turnSandbox = record.followConfigPolicy
        ? (record.nativePolicy?.sandbox.type ?? mode.sandbox.type)
        : mode.sandbox.type
      record.activeTurnSandbox = record.sandboxConstrained ? 'workspaceWrite' : turnSandbox
      record.deferredModeSync = false
      const response = await this.call<{ turn: Turn }>(
        'turn/start',
        this.turnParams(record, userInputs(prompt, options)),
      )
      sent?.(response.turn.id)
      return response.turn.id
    })
  }

  private cancelPendingTurn(record: ThreadRecord, prompting: Prompting): boolean {
    if (!prompting.cancel) return false
    prompting.cancelledBeforeDispatch = true
    if (record.prompting === prompting) {
      record.prompting = null
      record.activeTurnSandbox = null
    }
    prompting.resolve(stopped('cancelled'))
    return true
  }

  private dispatchDeferredInterrupt(
    record: ThreadRecord,
    prompting: Prompting,
    turnId: string,
  ): void {
    if (prompting.interruptedTurnId === turnId) return
    prompting.interruptedTurnId = turnId
    void this.interrupt(record.id, turnId).catch((error) => {
      const detail = error instanceof Error ? error.message : String(error)
      this.hooks.log(
        'warn',
        `Codex deferred turn/interrupt failed for ${record.id}/${turnId}: ${detail}`,
      )
      if (record.prompting === prompting) {
        this.finishCodexSuggestion(record, this.targets.get(record.id), 'abort')
        record.abandonedTurnIds.add(turnId)
        record.prompting = null
        record.activeTurnSandbox = null
        if (record.running?.id === turnId) record.running = null
        prompting.resolve(stopped('cancelled'))
      }
    })
  }

  /**
   * Runs `start`, which begins a turn and answers its id when it knows it, then resolves once that
   * turn ends; a turn Codex starts by itself is the one when `start` answers null.
   */
  private async runTurn(
    record: ThreadRecord,
    start: (prompting: Prompting) => Promise<string | null>,
  ): Promise<PromptResult> {
    record.lastCompletedTurnId = null
    if (record.running === null) this.resetCodexSuggestion(record.id)
    const done = new Promise<PromptResult>((resolve, reject) => {
      record.prompting = {
        turnId: null,
        cancel: false,
        interruptedTurnId: null,
        cancelledBeforeDispatch: false,
        resolve,
        reject,
      }
    })
    const prompting = record.prompting!
    try {
      const turnId = await start(prompting)
      if (prompting.cancelledBeforeDispatch) return done
      record.prompted = true
      if (record.prompting !== prompting) return done
      if (turnId !== null && prompting.turnId === null) {
        prompting.turnId = turnId
        if (record.agentTurnId === turnId) {
          record.agentTurnId = null
          const target = this.targets.get(record.id)
          if (target) {
            target.apply({ patches: [], effects: [{ kind: 'agentTurn', phase: 'joined' }] })
          }
        }
        if (prompting.cancel) this.dispatchDeferredInterrupt(record, prompting, turnId)
      }
    } catch (error) {
      if (record.prompting === prompting) {
        record.prompting = null
        record.activeTurnSandbox = null
      }
      throw error
    }
    void this.closed.then(() => {
      if (record.prompting !== prompting) return
      record.prompting = null
      record.activeTurnSandbox = null
      prompting.reject(new AgentRequestError('closed', 'The agent connection closed'))
    })
    return done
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
    const messages: string[] = []
    this.pending.delete(sessionId)
    this.collectors.set(sessionId, ({ method, params }) => {
      const item = (params as { item?: ThreadItem }).item
      if (method === 'item/completed' && item?.type === 'agentMessage' && item.text !== '') {
        messages.push(item.text)
      }
      if (
        method === 'item/agentMessage/delta' ||
        method === 'item/plan/delta' ||
        method === 'item/reasoning/summaryPartAdded' ||
        method === 'item/reasoning/summaryTextDelta' ||
        method === 'item/reasoning/textDelta' ||
        ((method === 'item/started' || method === 'item/completed') &&
          item?.type !== undefined &&
          item.type !== 'userMessage' &&
          item.type !== 'subAgentActivity')
      ) {
        options?.onActivity?.()
      }
    })
    let result: PromptResult
    try {
      result = await this.prompt(
        sessionId,
        typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : prompt,
      )
    } finally {
      this.collectors.delete(sessionId)
      this.unregister(sessionId)
    }
    const durationMs = Math.max(0, Math.round(performance.now() - startedAt))
    const model = result.models[0]?.model ?? this.threads.get(sessionId)?.settings.model ?? null
    return {
      texts: messages,
      tokens: result.tokens,
      model: model || null,
      models: result.models,
      durationMs,
      coldStartMs: null,
    }
  }

  /** `thread/inject_items`, as Responses API messages; false on a Codex that lacks it. */
  async injectHistory(sessionId: string, messages: readonly HistoryMessage[]): Promise<boolean> {
    const record = this.thread(sessionId)
    try {
      await this.rpcRequest(
        'thread/inject_items',
        {
          threadId: record.id,
          items: historyItems(messages),
        },
        { watchStall: true },
      )
      return true
    } catch (error) {
      if (error instanceof RpcError && error.code === METHOD_NOT_FOUND) return false
      throw this.toError(error)
    }
  }

  /** `turn/steer` into the running turn; with no turn, or another one now, the message stays. */
  async steer(
    sessionId: string,
    prompt: readonly PromptBlock[],
    options?: PromptOptions,
  ): Promise<'injected' | 'promptRequired'> {
    // A command waits for the turn to end and runs as a prompt of its own.
    if (!options?.interSession && parseCommand(prompt)) return 'promptRequired'
    const record = this.threads.get(sessionId)
    const turnId = record?.running?.id ?? record?.prompting?.turnId ?? record?.agentTurnId ?? null
    if (!turnId) return 'promptRequired'
    try {
      await this.rpcRequest(
        'turn/steer',
        {
          threadId: sessionId,
          input: userInputs(prompt, options),
          expectedTurnId: turnId,
        },
        { watchStall: true },
      )
      this.flushCodexSuggestionBoundary(sessionId, this.targets.get(sessionId), false)
      return 'injected'
    } catch (error) {
      if (
        error instanceof RpcError &&
        error.code === INVALID_REQUEST &&
        /turn/i.test(error.message)
      ) {
        return 'promptRequired'
      }
      throw this.toError(error)
    }
  }

  async cancel(sessionId: string): Promise<void> {
    const record = this.threads.get(sessionId)
    if (!record) return
    this.clearPlanProposeTimer(record)
    if (record.command) {
      record.command.abort()
      return
    }
    // A review's own turn runs inside the one it started, which is the one to stop.
    const turnId = record.prompting?.turnId ?? record.running?.id ?? record.agentTurnId ?? null
    if (turnId) {
      const prompting = record.prompting
      if (prompting?.turnId === turnId) {
        if (prompting.interruptedTurnId === turnId) return
        prompting.interruptedTurnId = turnId
      }
      try {
        await this.interrupt(sessionId, turnId)
      } catch (error) {
        if (prompting?.interruptedTurnId === turnId) prompting.interruptedTurnId = null
        throw error
      }
      return
    }
    // A cancel before the turn has its id goes once it does.
    if (record.prompting) record.prompting.cancel = true
  }

  private async interrupt(threadId: string, turnId: string): Promise<void> {
    try {
      await this.rpcRequest('turn/interrupt', { threadId, turnId }, { watchStall: true })
    } catch (error) {
      // The turn ended meanwhile.
      if (error instanceof RpcError && /no active turn/i.test(error.message)) return
      throw this.toError(error)
    }
  }

  async setMode(sessionId: string, modeId: string): Promise<void> {
    await this.setConfigOption(sessionId, 'mode', modeId)
  }

  async setConfigOption(
    sessionId: string,
    optionId: string,
    value: string | boolean,
  ): Promise<ConfigOption[]> {
    const record = this.threads.get(sessionId)
    if (!record) {
      throw new AgentRequestError('agent_error', t('agentRun.noSession', { id: sessionId }))
    }
    const models = await this.listModels()
    const previousModel = record.settings.model
    try {
      record.settings = applyOption(
        record.settings,
        models,
        optionId,
        value,
        record.customEffortLevels,
      )
    } catch (error) {
      if (error instanceof ConfigValueError) {
        throw new AgentRequestError('agent_error', error.message, -32602)
      }
      throw error
    }
    if (record.settings.model !== previousModel) {
      if (record.skills !== null) this.emitCommands(record, models)
      else if (record.skillsSeq === 0) void this.publishCommands(sessionId)
    }
    if (optionId === MODE_ID) {
      record.followConfigPolicy = false
      // 同步新权限模式给 Codex app-server 及已存在的原生子代理线程；若当前正卡在审批回调上，
      // 异步发送以避免 app-server 等待审批回复而与 setConfigOption 互相阻塞。
      const syncing = this.syncModeSettings(record)
      if (this.hasOpenApprovals(record.id)) {
        void syncing.catch((error: unknown) => {
          if (!this.isClosed) {
            this.hooks.log(
              'warn',
              `Could not sync Codex mode update for ${record.id}: ${(error as Error).message}`,
            )
          }
        })
      } else {
        await syncing
      }
    } else if (optionId === MODEL_ID && record.settings.model !== previousModel) {
      // Push model switches immediately so app-server thread settings stay in sync before the
      // next compaction, sample, or turn; defer when approvals are open to avoid RPC deadlock.
      const syncing = this.syncThreadSettings(record)
      if (this.hasOpenApprovals(record.id)) {
        void syncing.catch((error: unknown) => {
          if (!this.isClosed) {
            this.hooks.log(
              'warn',
              `Could not sync Codex model update for ${record.id}: ${(error as Error).message}`,
            )
          }
        })
      } else {
        await syncing
      }
    }
    const config = buildConfig(record.settings, models, record.customEffortLevels)
    record.configKey = JSON.stringify(config)
    return config
  }

  // Commands: Codex's own, which run through app-server instead of going to the model as text.

  /** Emits the session's commands for its active model and last read skills, when they changed. */
  private emitCommands(record: ThreadRecord, models: readonly Model[]): void {
    if (record.hidden || record.cwd === null || this.parents.has(record.id)) return
    const target = this.targets.get(record.id)
    if (!target || this.threads.get(record.id) !== record) return
    const model = findModel(models, record.settings.model)
    const commands = commandList(record.skills ?? [], model)
    const key = JSON.stringify(commands)
    if (record.commands === key) return
    record.commands = key
    target.apply({ patches: [{ op: 'session.update', changes: { commands } }], effects: [] })
  }

  /**
   * Sends the session its commands, Codex's for the active model and a `$name` for each skill,
   * when they changed.
   */
  private async publishCommands(threadId: string): Promise<void> {
    const record = this.threads.get(threadId)
    if (!record || record.hidden || record.cwd === null || this.parents.has(threadId)) return
    const seq = ++record.skillsSeq
    const [models, skills] = await Promise.all([
      this.listModels(),
      this.skills(record.cwd).catch((error: unknown) => {
        if (!this.isClosed) {
          this.hooks.log('warn', `Could not list Codex's skills: ${(error as Error).message}`)
        }
        return null
      }),
    ])
    if (this.isClosed || this.threads.get(threadId) !== record) return
    if (seq === record.skillsSeq) {
      if (skills !== null) record.skills = skills
      else if (record.skills === null) record.skills = []
    }
    // Prefer the latest catalog in case a model list refresh completed while skills were loading.
    const currentModels = this.knownModels.length > 0 ? this.knownModels : models
    this.emitCommands(record, currentModels)
  }

  private async skills(cwd: string | null): Promise<SkillMetadata[]> {
    const response = await this.call<SkillsListResponse>(
      'skills/list',
      cwd === null ? {} : { cwds: [cwd] },
    )
    return response.data.flatMap((entry) => entry.skills)
  }

  async readContextEstimates(sessionId: string, cwd: string): Promise<ContextEstimates> {
    const [skills, mcpServers] = await Promise.allSettled([
      this.skills(cwd).then(estimateSkills),
      this.mcpPages(sessionId).then(estimateMcpServers),
    ])
    return {
      skills: skills.status === 'fulfilled' ? skills.value : null,
      mcpServers: mcpServers.status === 'fulfilled' ? mcpServers.value : null,
    }
  }

  private runCommand(
    record: ThreadRecord,
    { name, rest }: ParsedCommand,
    prompt: readonly PromptBlock[],
    sent?: (ref: string) => void,
    options?: PromptOptions,
  ): Promise<PromptResult> {
    const usage = async () => usageMessage(name)
    switch (name) {
      case 'plan':
        return this.planCommand(record, rest, prompt, sent, options)
      case 'fast':
        return this.answer(record, () => this.speedAnswer(record, 'fast', rest))
      case 'ultrafast':
        return this.answer(record, () => this.speedAnswer(record, 'ultrafast', rest))
      case 'compact':
        return this.commandTurn(record, async () => {
          await this.call('thread/compact/start', { threadId: record.id })
          return null
        })
      case 'review':
        return this.review(
          record,
          rest ? { type: 'custom', instructions: rest } : { type: 'uncommittedChanges' },
        )
      case 'review-branch':
        return rest
          ? this.review(record, { type: 'baseBranch', branch: rest })
          : this.answer(record, usage)
      case 'review-commit':
        return rest
          ? this.review(record, { type: 'commit', sha: rest, title: null })
          : this.answer(record, usage)
      case 'goal':
        return this.goal(record, rest)
      case 'rename':
        // The new title comes back as `thread/name/updated`.
        return this.answer(record, async () => {
          if (!rest) return usageMessage(name)
          this.syncedThreadNames.delete(record.id)
          await this.call('thread/name/set', { threadId: record.id, name: rest })
          return null
        })
      case 'status':
        return this.answer(record, () => this.statusAnswer(record))
      case 'skills':
        return this.answer(record, async () => skillsMessage(await this.skills(record.cwd)))
      case 'mcp':
        return this.answer(record, (signal) => this.mcpAnswer(record, rest, signal))
    }
  }

  /** Runs a command that answers without a turn, and adds its answer to the thread. */
  private async answer(
    record: ThreadRecord,
    run: (signal: AbortSignal) => Promise<string | null>,
  ): Promise<PromptResult> {
    const controller = new AbortController()
    record.command = controller
    try {
      const text = await run(controller.signal)
      if (controller.signal.aborted) return stopped('cancelled')
      if (text !== null) this.say(record, text)
      return stopped('end_turn')
    } finally {
      record.command = null
    }
  }

  private say(record: ThreadRecord, markdown: string): void {
    const target = this.targets.get(record.id)
    if (target) target.apply(record.mapper.say(target.context(), markdown))
  }

  /** A command's turn, which takes the session's settings first, as a prompt's turn carries them. */
  private commandTurn(
    record: ThreadRecord,
    start: (prompting: Prompting) => Promise<string | null>,
  ): Promise<PromptResult> {
    return this.runTurn(record, async (prompting) => {
      await this.listModels()
      if (this.cancelPendingTurn(record, prompting)) return null
      await this.call('thread/settings/update', this.settingsParams(record))
      if (this.cancelPendingTurn(record, prompting)) return null
      return start(prompting)
    })
  }

  private review(record: ThreadRecord, target: ReviewTarget): Promise<PromptResult> {
    return this.commandTurn(record, async () => {
      const response = await this.call<ReviewStartResponse>('review/start', {
        threadId: record.id,
        target,
        delivery: 'inline',
      })
      return response.turn.id
    })
  }

  private goal(record: ThreadRecord, rest: string): Promise<PromptResult> {
    const threadId = record.id
    if (!rest) return this.answer(record, async () => usageMessage('goal'))
    switch (rest.toLowerCase()) {
      case 'pause':
        return this.answer(record, async () => {
          await this.call('thread/goal/set', { threadId, status: 'paused' })
          return null
        })
      case 'clear':
        return this.answer(record, async () => {
          await this.call('thread/goal/clear', { threadId })
          return null
        })
      case 'resume':
        return this.goalTurn(record, { status: 'active' })
    }
    if (rest.length > GOAL_MAX_LENGTH) {
      return this.answer(record, async () =>
        t('codex.command.goalTooLong', { max: GOAL_MAX_LENGTH }),
      )
    }
    return this.goalTurn(record, { objective: rest, status: 'active' })
  }

  /** Sets the goal, then follows the turn Codex starts for it, or starts one as codex-acp did. */
  private goalTurn(
    record: ThreadRecord,
    goal: { objective?: string; status: 'active' },
  ): Promise<PromptResult> {
    return this.commandTurn(record, async (prompting) => {
      await this.call<ThreadGoalSetResponse>('thread/goal/set', { threadId: record.id, ...goal })
      if (await this.goalStarted(record, prompting)) return null
      if (this.cancelPendingTurn(record, prompting)) return null
      const response = await this.call<{ turn: Turn }>(
        'turn/start',
        this.turnParams(record, [{ type: 'text', text: GOAL_CONTINUATION, text_elements: [] }]),
      )
      return response.turn.id
    })
  }

  /**
   * Whether Codex starts a turn for the goal: one that starts within the grace period, or later
   * while the thread stays active.
   */
  private goalStarted(record: ThreadRecord, prompting: Prompting): Promise<boolean> {
    if (prompting.turnId !== null) return Promise.resolve(true)
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null
      let active = false
      const finish = (started: boolean) => {
        if (timer) clearTimeout(timer)
        if (record.watch === watch) record.watch = null
        resolve(started)
      }
      const watch = (event: ThreadEvent) => {
        if (event === 'turn') finish(true)
        else if (event === 'active') {
          active = true
          if (timer) clearTimeout(timer)
          timer = null
        } else if (active) finish(false)
      }
      record.watch = watch
      timer = setTimeout(() => finish(false), GOAL_TURN_GRACE_MS)
      void this.closed.then(() => finish(false))
    })
  }

  /**
   * `/plan`: toggles plan mode when used alone, sets it explicitly on `on`/`off`, or switches into
   * plan mode and runs the accompanying prompt (and any attachments) in the same turn.
   */
  private planCommand(
    record: ThreadRecord,
    rest: string,
    prompt: readonly PromptBlock[],
    sent?: (ref: string) => void,
    options?: PromptOptions,
  ): Promise<PromptResult> {
    const trailing = prompt.slice(1)
    const hasTrailingContent = trailing.some(
      (block) => block.type !== 'text' || block.text.trim() !== '',
    )
    if (!hasTrailingContent) {
      if (!rest) return this.togglePlan(record)
      const lowered = rest.toLowerCase()
      if (lowered === 'on' || lowered === 'off') {
        return this.setPlan(record, lowered === 'on' ? 'plan' : 'default')
      }
    }
    const turnPrompt: PromptBlock[] = rest
      ? [{ type: 'text', text: rest }, ...trailing]
      : [...trailing]
    return this.promptTurn(record, turnPrompt, sent, options, (models) => {
      record.settings = applyOption(record.settings, models, COLLABORATION_ID, 'plan')
      this.publishConfig(record, models)
    })
  }

  /** `/plan` turns plan mode on, and off again. */
  private togglePlan(record: ThreadRecord): Promise<PromptResult> {
    return this.setPlan(record, record.settings.collaboration === 'plan' ? 'default' : 'plan')
  }

  /** Sets plan collaboration mode for subsequent turns without starting a model turn. */
  private setPlan(record: ThreadRecord, value: 'default' | 'plan'): Promise<PromptResult> {
    return this.answer(record, async (signal) => {
      const models = await this.listModels()
      if (signal.aborted) return null
      record.settings = applyOption(record.settings, models, COLLABORATION_ID, value)
      this.publishConfig(record, models)
      return null
    })
  }

  /** `/fast` or `/ultrafast [on|off|status]`: toggles or inspects a speed tier for the current model. */
  private async speedAnswer(
    record: ThreadRecord,
    kind: 'fast' | 'ultrafast',
    rest: string,
  ): Promise<string> {
    const arg = parseFastArg(rest)
    if (arg === 'invalid') return t(`codex.${kind}.usage`)
    const models = await this.listModels()
    const model = findModel(models, record.settings.model)
    const tier = kind === 'fast' ? fastTier(model) : ultrafastTier(model)
    if (!tier) {
      return record.settings.model
        ? t(`codex.${kind}.unsupported`, { model: record.settings.model })
        : t(`codex.${kind}.unsupportedNoModel`)
    }
    const active = resolveServiceTier(record.settings.serviceTier, model)
    const isOn = active !== null && active.toLowerCase() === tier.toLowerCase()
    if (arg === 'status') {
      return t(isOn ? `codex.${kind}.statusOn` : `codex.${kind}.statusOff`)
    }
    const next = arg === 'toggle' ? !isOn : arg === 'on'
    record.settings = applyOption(
      record.settings,
      models,
      SERVICE_TIER_ID,
      next ? tier : STANDARD_SERVICE_TIER,
    )
    this.publishConfig(record, models)
    return t(next ? `codex.${kind}.on` : `codex.${kind}.off`)
  }

  /** Sets the collaboration mode of the session's next turns, and shows it in its options. */
  private async setCollaboration(record: ThreadRecord, value: 'default' | 'plan'): Promise<void> {
    const models = await this.listModels()
    record.settings = applyOption(record.settings, models, COLLABORATION_ID, value)
    this.publishConfig(record, models)
  }

  private publishConfig(record: ThreadRecord, models: readonly Model[]): void {
    const target = this.targets.get(record.id)
    if (!target) return
    const config = buildConfig(record.settings, models, record.customEffortLevels)
    const key = JSON.stringify(config)
    if (record.configKey === key) return
    record.configKey = key
    target.apply({
      patches: [
        {
          op: 'session.update',
          changes: { config: mergeConfig(target.context().thread.session.config, config) },
        },
      ],
      effects: [],
    })
  }

  private async statusAnswer(record: ThreadRecord): Promise<string> {
    await this.syncContextUsage(record)
    const limits = await this.readLimits().catch((error: unknown) => {
      if (this.isClosed) throw error
      this.hooks.log('warn', `Could not read Codex's limits: ${(error as Error).message}`)
      return null
    })
    const account = this.account ?? (await this.refreshAccount())
    const mode = modeOf(record.settings.mode) ?? modeOf(DEFAULT_MODE)!
    const rawApproval = record.followConfigPolicy
      ? (record.nativePolicy?.approvalPolicy ?? mode.approvalPolicy)
      : mode.approvalPolicy
    const rawSandbox = record.followConfigPolicy
      ? (record.nativePolicy?.sandbox ?? mode.sandbox)
      : mode.sandbox
    return statusMessage({
      model: record.settings.model,
      effort: record.settings.effort,
      cwd: record.cwd ?? '',
      approval: typeof rawApproval === 'string' ? rawApproval : 'granular',
      sandbox: rawSandbox.type === 'externalSandbox' ? 'external-sandbox' : sandboxMode(rawSandbox),
      account,
      sessionId: record.id,
      usage: record.usage,
      activeContextTokens: record.calibratedContextTokens,
      limits,
      now: Date.now(),
    })
  }

  private async mcpAnswer(
    record: ThreadRecord,
    rest: string,
    signal: AbortSignal,
  ): Promise<string | null> {
    const args = rest.split(/\s+/).filter((arg) => arg !== '')
    if (args.length === 0) return mcpStatusMessage((await this.mcpServers(record.id)).servers)
    if (args.length === 1 && args[0]!.toLowerCase() === 'reconnect') {
      return this.mcpReconnect(record, signal)
    }
    return t('codex.mcp.arguments')
  }

  /** The MCP servers as the thread runs them; Codex's configured ones for a thread it lacks. */
  private async mcpServers(
    threadId: string,
  ): Promise<{ servers: McpServerStatus[]; live: boolean }> {
    try {
      return { servers: await this.mcpPages(threadId), live: true }
    } catch (error) {
      if (!(error instanceof AgentRequestError) || error.code !== RESOURCE_NOT_FOUND) throw error
      return { servers: await this.mcpPages(null), live: false }
    }
  }

  private async mcpPages(threadId: string | null): Promise<McpServerStatus[]> {
    const servers: McpServerStatus[] = []
    const seen = new Set<string>()
    let cursor: string | null = null
    do {
      const page: ListMcpServerStatusResponse = await this.call<ListMcpServerStatusResponse>(
        'mcpServerStatus/list',
        { cursor, detail: 'toolsAndAuthOnly', ...(threadId ? { threadId } : {}) },
      )
      servers.push(...page.data)
      cursor = page.nextCursor
      if (cursor !== null && seen.has(cursor)) break
      if (cursor !== null) seen.add(cursor)
    } while (cursor !== null)
    return servers
  }

  /** `/mcp reconnect`: reloads the MCP configuration, then waits for the servers to start. */
  private async mcpReconnect(record: ThreadRecord, signal: AbortSignal): Promise<string | null> {
    const before = await this.mcpServers(record.id)
    if (before.servers.length === 0) return t('codex.mcp.none')
    const after = this.startup.version()
    try {
      await this.call('config/mcpServer/reload')
    } catch (error) {
      if (this.isClosed) throw error
      const notes = [t('codex.mcp.reloadFailed', { error: errorDetail((error as Error).message) })]
      return reconnectMessage(notes, mcpStatusMessage((await this.mcpServers(record.id)).servers))
    }
    const notes = [t('codex.mcp.reloaded')]
    let list = await this.mcpServers(record.id)
    let startup: StartupResult | null = { failed: [] }
    const names = list.servers
      .filter((server) => server.runtimeStatus !== 'disabled')
      .map((server) => server.name)
    if (list.live && names.length > 0) {
      startup = await this.startup.wait(names, after, record.id, signal, MCP_STARTUP_TIMEOUT_MS)
      if (signal.aborted) return null
      list = await this.mcpServers(record.id)
    }
    // Kettu opens no sign-in page for an MCP server, as it did not for codex-acp.
    const signIn = new Set(
      list.servers
        .filter((server) => server.runtimeStatus === 'authenticationRequired')
        .map((server) => server.name),
    )
    for (const failure of startup?.failed ?? []) {
      if (failure.reauthenticate) signIn.add(failure.server)
    }
    for (const name of signIn) {
      notes.push(t('codex.mcp.signInUnsupported', { name: inlineCode(name) }))
    }
    if (startup === null) notes.push(t('codex.mcp.stillStarting'))
    const errors = new Map(
      (startup?.failed ?? []).map((failure) => [failure.server, failure.error]),
    )
    return reconnectMessage(notes, mcpStatusMessage(list.servers, errors))
  }

  // Hidden sessions: ephemeral threads, which app-server never writes to disk.

  get hiddenSessions(): boolean {
    return this.initialized
  }

  get unpromptedSessions(): boolean {
    return this.hiddenSessions
  }

  async removeHidden(sessionId: string, log: (message: string) => void): Promise<void> {
    this.unregister(sessionId)
    const record = this.threads.get(sessionId)
    this.threads.delete(sessionId)
    const failed = (error: unknown): void => {
      if (!this.isClosed) log((error as Error).message)
    }
    // A thread from an earlier run was ephemeral, or never prompted, so nothing of it is left.
    if (!record) return
    // A prepared session that was never prompted has nothing on disk either.
    if (!record.hidden && record.prompted) {
      await this.deleteSession(sessionId).catch(failed)
      return
    }
    await this.closeSession(sessionId).catch(failed)
  }

  async readLimits(): Promise<PlanLimit[]> {
    const response = await this.call<GetAccountRateLimitsResponse>('account/rateLimits/read')
    this.syncPlanFromLimits(rateLimitsPlanType(response))
    const now = Date.now()
    const mapped = mapRateLimitsResponse(response, now)
    if (mapped.balances.length > 0 || mapped.hasCreditsField) {
      this.hooks.balances?.(mapped.balances)
    }
    if (mapped.creditsUnavailable) {
      this.hooks.codexCredits?.('unavailable', now)
    } else if (mapped.creditsAvailable) {
      this.hooks.codexCredits?.('available', now)
    }
    return mapped.limits
  }
}
