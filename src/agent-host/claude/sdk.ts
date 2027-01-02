// The parts of the Claude Agent SDK that Kettu uses, typed here because the package is never a
// dependency: its license grants no right to ship it, so Kettu installs it on first use into its
// data folder and loads it from there. Only the fields Kettu reads are named; the SDK sends more.
// It holds types only and imports nothing of Kettu's: the harness checks compile it alone against
// each new SDK's declarations.

import type { ChildProcess } from 'node:child_process'
import type { GatewayRow } from '../agent-gateway/listing'

export type PermissionMode =
  'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'dontAsk' | 'auto'

export type SettingSource = 'user' | 'project' | 'local'

export type RuleDestination =
  'userSettings' | 'projectSettings' | 'localSettings' | 'session' | 'cliArg'

export interface PermissionRule {
  toolName: string
  ruleContent?: string
}

/** A change to the permission settings a permission request suggests. */
export type PermissionUpdate =
  | {
      type: 'addRules' | 'replaceRules' | 'removeRules'
      rules: PermissionRule[]
      behavior: 'allow' | 'deny' | 'ask'
      destination: RuleDestination
    }
  | { type: 'setMode'; mode: PermissionMode; destination: RuleDestination }
  | {
      type: 'addDirectories' | 'removeDirectories'
      directories: string[]
      destination: RuleDestination
    }

export interface ToolPermissionContext {
  signal: AbortSignal
  suggestions?: PermissionUpdate[]
  toolUseID: string
  /** Set when a subagent asks: its task id. */
  agentID?: string
  title?: string
  displayName?: string
  description?: string
  blockedPath?: string
  /** The CLI would not offer to remember the answer. */
  suppressAlwaysAllowRule?: boolean
  /** Auto mode could not check the call, so only the user may allow it: no plugin or saved answer. */
  autoModeUnchecked?: boolean
}

export type PermissionResult =
  | {
      behavior: 'allow'
      updatedInput?: Record<string, unknown>
      updatedPermissions?: PermissionUpdate[]
      toolUseID?: string
    }
  | { behavior: 'deny'; message: string; interrupt?: boolean; toolUseID?: string }

export type CanUseTool = (
  toolName: string,
  input: Record<string, unknown>,
  context: ToolPermissionContext,
) => Promise<PermissionResult>

/** A tool call about to run; a decision here runs before permission modes and `canUseTool`. */
export interface PreToolUseHookInput {
  hook_event_name: 'PreToolUse'
  session_id: string
  tool_name: string
  tool_input: unknown
  tool_use_id: string
  agent_id?: string
}

export interface PreToolUseHookOutput {
  hookSpecificOutput?: {
    hookEventName: 'PreToolUse'
    permissionDecision?: 'allow' | 'deny' | 'ask'
    permissionDecisionReason?: string
  }
}

export type PreToolUseHook = (
  input: PreToolUseHookInput,
  toolUseId: string | undefined,
  options: { signal: AbortSignal },
) => Promise<PreToolUseHookOutput>

export interface PostToolUseHookInput {
  hook_event_name: 'PostToolUse'
  session_id: string
  tool_name: string
  tool_use_id: string
  /** Set for a tool of a subagent. */
  agent_id?: string
}

export type PostToolUseHook = (
  input: PostToolUseHookInput,
  toolUseId: string | undefined,
  options: { signal: AbortSignal },
) => Promise<{
  hookSpecificOutput?: { hookEventName: 'PostToolUse'; additionalContext?: string }
}>

/** Claude Code switched the session's model. */
export interface PostModelSwitchHookInput {
  hook_event_name: 'PostModelSwitch'
  session_id: string
  /** What was asked for: an alias such as `opus`, a model id, or null for the default. */
  requested_model: string | null
  /** `command` is `/model`, `picker` its picker, `sdk` a `setModel()` and `auto` a fallback. */
  source: 'command' | 'picker' | 'sdk' | 'auto' | 'resume'
}

export type PostModelSwitchHook = (
  input: PostModelSwitchHookInput,
  toolUseId: string | undefined,
  options: { signal: AbortSignal },
) => Promise<Record<string, never>>

/** One scheduled cron or wakeup entry reported by Claude Code's `Stop` hook. */
export interface SessionCronSummary {
  id: string
  schedule: string
  recurring: boolean
  prompt: string
}

/** The session's main thread stopped at the end of a turn. */
export interface StopHookInput {
  hook_event_name: 'Stop'
  session_id: string
  stop_hook_active: boolean
  /** The cron jobs, wakeups and `/loop`s that will wake the session later; older CLIs leave it out. */
  session_crons?: SessionCronSummary[]
}

export type StopHook = (
  input: StopHookInput,
  toolUseId: string | undefined,
  options: { signal: AbortSignal },
) => Promise<Record<string, never>>

/** A request from an MCP server for the user: a form to fill in, or a page to open. */
export interface ElicitationRequest {
  serverName: string
  message: string
  mode?: 'form' | 'url'
  /** The page to open, in `url` mode. */
  url?: string
  /** What the completion of a `url` request names. */
  elicitationId?: string
  /** The form's JSON Schema, in `form` mode. */
  requestedSchema?: Record<string, unknown>
  /** From the server's `_meta['anthropic/permissionDisplay']`: a header, a short name, a line. */
  title?: string
  displayName?: string
  description?: string
}

/** The MCP SDK's `ElicitResult`, which the Agent SDK passes to the server. */
export interface ElicitationResult {
  action: 'accept' | 'decline' | 'cancel'
  content?: Record<string, string | number | boolean | string[]>
}

export type OnElicitation = (
  request: ElicitationRequest,
  options: { signal: AbortSignal; requestId: string },
) => Promise<ElicitationResult | null>

/** A page an accepted `url` request opened is done, as its server reported. */
export interface ElicitationCompleteMessage {
  type: 'system'
  subtype: 'elicitation_complete'
  mcp_server_name: string
  elicitation_id: string
  uuid: string
  session_id: string
}

export interface SpawnOptions {
  command: string
  args: string[]
  cwd?: string
  env: Record<string, string | undefined>
  signal: AbortSignal
}

export interface HttpMcpServer {
  type: 'http' | 'sse'
  url: string
  headers?: Record<string, string>
}

export interface StdioMcpServer {
  type: 'stdio'
  command: string
  args?: string[]
  env?: Record<string, string>
}

export type McpServerConfig = HttpMcpServer | StdioMcpServer

export interface McpSetServersResult {
  added: string[]
  removed: string[]
  /** Why each server that failed to connect did, by name. */
  errors: Record<string, string>
}

/** A server the query runs or connects to; `pending` while it is still connecting. */
export interface McpServerStatus {
  name: string
  status: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled'
}

/** The settings layer a query adds on top of the files. */
export interface FlagSettings {
  disableAllHooks?: boolean
  ultracode?: boolean
  effortLevel?: string | null
  fastMode?: boolean
  showThinkingSummaries?: boolean
  [key: string]: unknown
}

export interface QueryOptions {
  cwd: string
  /** Extra directories outside `cwd` granted to the session. */
  additionalDirectories?: string[]
  env: Record<string, string | undefined>
  pathToClaudeCodeExecutable: string
  spawnClaudeCodeProcess: (options: SpawnOptions) => ChildProcess
  abortController?: AbortController
  includePartialMessages?: boolean
  /** Sends the `hook_*` messages of every hook, not just those of SessionStart and Setup. */
  includeHookEvents?: boolean
  forwardSubagentText?: boolean
  perTaskStopAffordance?: boolean
  /** The level the session starts at, until its flag settings name another. */
  effort?: string
  /** A `prompt_suggestion` after each turn, which Claude Code skips on its own in some cases. */
  promptSuggestions?: boolean
  settingSources?: SettingSource[]
  systemPrompt?: string | { type: 'preset'; preset: 'claude_code'; append?: string }
  /** The built-in tools, by name; an empty list has none. */
  tools?: string[] | { type: 'preset'; preset: 'claude_code' }
  /** Tools that run without asking, as `mcp__<server>__<tool>` for an MCP server's. */
  allowedTools?: string[]
  disallowedTools?: string[]
  /** Only `mcpServers`, and none of the settings' servers. */
  strictMcpConfig?: boolean
  permissionMode?: PermissionMode
  allowDangerouslySkipPermissions?: boolean
  canUseTool?: CanUseTool
  /** Asks where auto mode's check does not run, such as behind a gateway, instead of refusing. */
  askWhenAutoModeCannotCheck?: boolean
  /** Without it the SDK declines every MCP server's request that no hook answers. */
  onElicitation?: OnElicitation
  /** Callbacks Claude Code runs on its hook events, even with `disableAllHooks`. */
  hooks?: {
    PreToolUse?: { matcher?: string; hooks: PreToolUseHook[] }[]
    PostToolUse?: { hooks: PostToolUseHook[] }[]
    PostModelSwitch?: { hooks: PostModelSwitchHook[] }[]
    Stop?: { hooks: StopHook[] }[]
  }
  mcpServers?: Record<string, McpServerConfig>
  /** Plugin folders loaded for the session beside the user's own plugins. */
  plugins?: { type: 'local'; path: string }[]
  /**
   * The path of a file of flag settings. The SDK writes settings given inline onto Claude Code's
   * command line, which other accounts on the computer can read.
   */
  settings?: string
  extraArgs?: Record<string, string | null>
  persistSession?: boolean
  /** The id a new session gets. */
  sessionId?: string
  resume?: string
  resumeSessionAt?: string
  forkSession?: boolean
  stderr?: (text: string) => void
}

export interface TextBlock {
  type: 'text'
  text: string
}

export interface ImageBlock {
  type: 'image'
  source: { type: 'base64'; media_type: string; data: string } | { type: string }
}

export interface ThinkingBlock {
  type: 'thinking'
  thinking: string
}

export interface ToolUseBlock {
  type: 'tool_use' | 'server_tool_use' | 'mcp_tool_use'
  id: string
  name: string
  input: unknown
}

export interface ToolResultBlock {
  type: 'tool_result'
  tool_use_id: string
  content?: string | (TextBlock | ImageBlock | { type: string })[]
  is_error?: boolean
}

export type ContentBlock =
  TextBlock | ImageBlock | ThinkingBlock | ToolUseBlock | ToolResultBlock | { type: string }

export interface ApiUsage {
  input_tokens?: number | null
  output_tokens?: number | null
  cache_read_input_tokens?: number | null
  cache_creation_input_tokens?: number | null
  /** What of the written tokens is kept for five minutes and for an hour. */
  cache_creation?: {
    ephemeral_5m_input_tokens?: number | null
    ephemeral_1h_input_tokens?: number | null
  } | null
}

export interface ModelUsage {
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens: number
  cacheCreationInputTokens: number
  contextWindow?: number
}

export interface UserInput {
  type: 'user'
  message: { role: 'user'; content: string | ContentBlock[] }
  parent_tool_use_id: null
  uuid: string
  session_id: string
  priority?: 'now' | 'next' | 'later'
  /** Present in Claude Code with `quick_reply_v1`, though not in the SDK's published types. */
  quick_reply?: boolean
}

export interface AssistantMessage {
  type: 'assistant'
  message: {
    id: string
    model?: string
    content: ContentBlock[]
    usage?: ApiUsage
    /** `refusal` on the message Claude Code writes itself when safeguards end the turn. */
    stop_reason?: string | null
  }
  parent_tool_use_id: string | null
  /** A message of a subagent: its task id. */
  agent_id?: string
  error?: string
  uuid: string
  session_id: string
}

export interface UserMessage {
  type: 'user'
  message: { role: 'user'; content: string | ContentBlock[] }
  parent_tool_use_id: string | null
  agent_id?: string
  tool_use_result?: unknown
  isSynthetic?: boolean
  isReplay?: boolean
  /** Claude Code's own message that asks the same model again after safeguards cut its reply. */
  refusal_retry?: boolean
  priority?: 'now' | 'next' | 'later'
  uuid?: string
  session_id: string
}

export interface ResultMessage {
  type: 'result'
  subtype: string
  is_error: boolean
  result?: string
  errors?: string[]
  permission_denials?: { tool_name: string; tool_use_id: string; auto_mode_unchecked?: string }[]
  stop_reason: string | null
  terminal_reason?: string
  user_message_uuid?: string
  user_message_uuids?: string[]
  total_cost_usd: number
  usage: ApiUsage
  modelUsage: Record<string, ModelUsage>
  session_id: string
}

export interface StreamEvent {
  type: 'stream_event'
  event: {
    type: string
    message?: { id: string; model?: string; usage?: ApiUsage }
    index?: number
    content_block?: ContentBlock
    delta?: { type: string; text?: string; thinking?: string; partial_json?: string }
    /** On `message_delta`: the message's usage so far, its output tokens final. */
    usage?: ApiUsage
  }
  parent_tool_use_id: string | null
  agent_id?: string
  session_id: string
}

export interface SystemMessage {
  type: 'system'
  subtype: string
  session_id: string
  [key: string]: unknown
}

/**
 * How far the thinking block being written has come, while its text is hidden. An estimate, not the
 * billed output tokens. Older CLIs do not send it.
 */
export interface ThinkingTokensMessage extends SystemMessage {
  subtype: 'thinking_tokens'
  /** The running total of the current thinking block. */
  estimated_tokens: number
  estimated_tokens_delta: number
  /** Not in the SDK's types, which name no subagent here; read in case one comes. */
  agent_id?: string
  parent_tool_use_id?: string | null
}

/** Safeguards refused a request, and another model answers it instead. */
export interface ModelRefusalFallbackMessage extends SystemMessage {
  subtype: 'model_refusal_fallback'
  /** Only `retry` is sent today; the others stay for older CLIs. */
  direction?: 'retry' | 'revert' | 'sticky'
  /** `session`, also when absent: the session goes on with that model. `local`: one answer only. */
  scope?: 'session' | 'local'
  original_model: string
  fallback_model: string
  /** An open set, such as `cyber`; null or absent when the API named none. */
  api_refusal_category?: string | null
  api_refusal_explanation?: string | null
  /** What Claude Code tells the user about it. */
  content: string
  /** The replies it takes back, by the `uuid` their messages came with. */
  retracted_message_uuids?: string[]
}

/**
 * Immediate short reply emitted for a mid-turn user message sent with `quick_reply: true` while
 * the main turn continues uninterrupted. Present in CLIs advertising `quick_reply_v1`.
 */
export interface QuickReplyMessage extends SystemMessage {
  subtype: 'quick_reply'
  /** The uuid of the steered user message this quick reply answers. */
  message_uuid: string
  /** Short reply text generated beside the running turn. */
  text: string
  uuid?: string
}

/** Lifecycle update emitted for queued/started/completed/cancelled user messages. */
export interface CommandLifecycleMessage {
  type: 'command_lifecycle'
  command_uuid: string
  state: 'queued' | 'started' | 'completed' | 'cancelled' | string
  uuid?: string
  session_id?: string
}

export interface ToolUseSummaryMessage {
  type: 'tool_use_summary'
  summary: string
  preceding_tool_use_ids: string[]
  session_id: string
}

export interface RateLimitEvent {
  type: 'rate_limit_event'
  rate_limit_info: unknown
  session_id: string
}

/** Claude Code's guess at the user's next prompt, sent after the turn has gone idle. */
export interface PromptSuggestionMessage {
  type: 'prompt_suggestion'
  suggestion: string
  session_id: string
}

export type SdkMessage =
  | AssistantMessage
  | UserMessage
  | ResultMessage
  | StreamEvent
  | SystemMessage
  | QuickReplyMessage
  | CommandLifecycleMessage
  | RateLimitEvent
  | ToolUseSummaryMessage
  | PromptSuggestionMessage
  | { type: string; subtype?: string; session_id?: string }

export interface ModelInfo {
  value: string
  /** The model id the row stands for: another one for an alias such as `opus`, else its own. */
  resolvedModel?: string
  displayName: string
  description: string
  supportsEffort?: boolean
  supportedEffortLevels?: string[]
  supportsFastMode?: boolean
  supportsAutoMode?: boolean
  /** Set by Kettu on a model of the gateway the agent's configuration names. */
  gateway?: GatewayRow
}

export interface AccountInfo {
  email?: string
  organization?: string
  subscriptionType?: string
  tokenSource?: string
  apiKeySource?: string
  apiProvider?: string
}

export interface SlashCommandInfo {
  name: string
  description: string
  argumentHint?: string | string[]
  source?: string
  type?: string
}

export interface InitializeAnswer {
  commands: SlashCommandInfo[]
  models: ModelInfo[]
  account?: AccountInfo
  fast_mode_state?: string
  /** The version of the Claude Code process that runs the session's turns. */
  claude_code_version?: string
  /** Feature capability flags reported by the CLI (e.g. `quick_reply_v1`). */
  capabilities?: string[]
}

export interface ContextUsageAnswer {
  categories: { name: string; tokens: number; isDeferred?: boolean }[]
  totalTokens: number
  maxTokens: number
  rawMaxTokens?: number
  model?: string
  memoryFiles?: { path: string; type?: string; tokens: number }[]
  mcpTools?: { name: string; serverName?: string; tokens: number; isLoaded?: boolean }[]
  agents?: { agentType: string; source?: string; tokens: number }[]
  skills?: { skillFrontmatter?: { name: string; source?: string; tokens: number }[] }
}

export interface UsageWindow {
  utilization: number | null
  resets_at: string | null
}

export interface UsageAnswer {
  rate_limits_available?: boolean
  rate_limits?: {
    five_hour?: UsageWindow | null
    seven_day?: UsageWindow | null
    seven_day_opus?: UsageWindow | null
    seven_day_sonnet?: UsageWindow | null
    model_scoped?: ({ display_name: string } & UsageWindow)[] | null
  } | null
}

export interface SideQuestionAnswer {
  response: string
  /** Set when Claude Code wrote a note in place of an answer. */
  synthetic: boolean
}

export interface Query extends AsyncIterable<SdkMessage> {
  interrupt(): Promise<void>
  setPermissionMode(mode: PermissionMode): Promise<void>
  setModel(model?: string): Promise<void>
  applyFlagSettings(settings: FlagSettings): Promise<void>
  initializationResult(): Promise<InitializeAnswer>
  getContextUsage(options?: { detail?: 'summary' | 'full' }): Promise<ContextUsageAnswer>
  accountInfo(): Promise<AccountInfo>
  stopTask(taskId: string): Promise<void>
  /**
   * Backgrounds in-flight foreground tasks (shell commands and subagents), like pressing Ctrl+B.
   * Returns false when `toolUseId` matched no foreground task; throws when background tasks are
   * disabled for the session.
   */
  backgroundTasks?(toolUseId?: string): Promise<boolean>
  /** Takes back a message Claude Code has not read, by its uuid; false when it is too late. */
  cancelAsyncMessage?(uuid: string): Promise<boolean>
  /** Present in the SDK Kettu pins, though not in its published types. */
  getTaskOutput?(taskId: string): Promise<{
    output: string
    total_bytes?: number
    truncated?: boolean
  }>
  /**
   * Replaces the servers the query added by itself, those of its `mcpServers` option among them,
   * over the control channel; the settings files' servers stay.
   */
  setMcpServers(servers: Record<string, McpServerConfig>): Promise<McpSetServersResult>
  mcpServerStatus(): Promise<McpServerStatus[]>
  close(): void
  /** Present in the SDK Kettu pins, though not in its published types. */
  generateSessionTitle?(description: string, options: { persist: boolean }): Promise<string | null>
  /** Stores a title this query generated. Present beside `generateSessionTitle` in the pinned SDK. */
  renameSession?(title: string, sessionId?: string): Promise<void>
  /** Pauses or resumes post-turn prompt suggestions when the session leaves or enters view. */
  setPromptSuggestionsPaused?(paused: boolean): Promise<void>
  /**
   * Claude Code's `/btw`: answers from the whole conversation, the running turn included, with no
   * tools and nothing kept in the transcript. Null when there was nothing to answer. Present in
   * the SDK Kettu pins, though not in its published types.
   */
  askSideQuestion?(
    question: string,
    options?: { history?: { question: string; response: string }[]; signal?: AbortSignal },
  ): Promise<SideQuestionAnswer | null>
  usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET?(options: {
    skipBehaviors?: boolean
  }): Promise<UsageAnswer>
}

export interface SessionInfo {
  sessionId: string
  summary: string
  lastModified: number
  customTitle?: string
  firstPrompt?: string
  cwd?: string
}

export interface StoredMessage {
  type: 'user' | 'assistant' | 'system'
  uuid: string
  session_id: string
  message: unknown
  parent_tool_use_id: string | null
}

export interface ResolvedSettings {
  effective: Record<string, unknown>
  /** Each source's own settings, lowest precedence first: `user`, `project`, `local` and others. */
  sources: { source: string; settings: Record<string, unknown>; path?: string }[]
}

/** The SDK's module, as its entry exports it. */
export interface ClaudeSdk {
  query(params: { prompt: AsyncIterable<UserInput>; options: QueryOptions }): Query
  listSessions(options: { dir: string; limit?: number; offset?: number }): Promise<SessionInfo[]>
  getSessionInfo(sessionId: string, options: { dir: string }): Promise<SessionInfo | undefined>
  getSessionMessages(sessionId: string, options: { dir: string }): Promise<StoredMessage[]>
  getSubagentMessages(
    sessionId: string,
    agentId: string,
    options: { dir: string },
  ): Promise<StoredMessage[]>
  deleteSession(sessionId: string, options: { dir?: string }): Promise<void>
  forkSession(
    sessionId: string,
    options: { dir: string; upToMessageId?: string; title?: string },
  ): Promise<{ sessionId: string }>
  resolveSettings(options: {
    cwd: string
    settingSources?: SettingSource[]
  }): Promise<ResolvedSettings>
  filterEscalatingDefaultMode(resolved: ResolvedSettings): Record<string, unknown>
}
