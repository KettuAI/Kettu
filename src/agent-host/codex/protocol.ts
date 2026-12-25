// The part of `codex app-server`'s JSON-RPC protocol Kettu uses, as Codex 0.166.0 defines it. Only
// the fields Kettu reads or sends are typed; the server sends many more, which nothing here reads,
// so a newer Codex that adds fields keeps working.
// Adapted from the TypeScript types `codex app-server generate-ts` writes for Codex 0.166.0
// (Apache-2.0, Copyright OpenAI):
// https://github.com/openai/codex/tree/rust-v0.166.0/codex-rs/app-server-protocol

import type { GatewayRow } from '../agent-gateway/listing'

export type RequestId = string | number

export interface ClientInfo {
  name: string
  title: string | null
  version: string
}

export interface InitializeParams {
  clientInfo: ClientInfo
  capabilities: {
    experimentalApi: boolean
    requestAttestation: boolean
    optOutNotificationMethods?: string[] | null
  } | null
}

export interface InitializeResponse {
  /** `<client name>/<Codex version> (<os>; <arch>) ...` */
  userAgent: string
  codexHome: string
  platformFamily?: string
  platformOs?: string
}

export type ReasoningEffort = string

export type AskForApproval =
  | 'untrusted'
  | 'on-failure'
  | 'on-request'
  | 'never'
  | {
      granular: {
        sandbox_approval: boolean
        rules: boolean
        skill_approval: boolean
        request_permissions: boolean
        mcp_elicitations: boolean
      }
    }

export type ApprovalsReviewer = 'user' | 'auto_review' | 'guardian_subagent'

export type SandboxPolicy =
  | { type: 'dangerFullAccess' }
  | { type: 'readOnly'; networkAccess: boolean }
  | { type: 'externalSandbox'; networkAccess: unknown }
  | {
      type: 'workspaceWrite'
      writableRoots: string[]
      networkAccess: boolean
      excludeTmpdirEnvVar: boolean
      excludeSlashTmp: boolean
    }

export type CollaborationModeKind = 'plan' | 'default'

export interface CollaborationMode {
  mode: CollaborationModeKind
  settings: {
    model: string
    reasoning_effort: ReasoningEffort | null
    developer_instructions: null
  }
}

export type JsonValue =
  null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue | undefined }

export type ThreadStatus =
  | { type: 'notLoaded' }
  | { type: 'idle' }
  | { type: 'systemError' }
  | { type: 'active'; activeFlags: string[] }

export interface SubAgentThreadSpawnSource {
  parent_thread_id?: string | null
  parentThreadId?: string | null
  depth?: number
  agent_path?: string | null
  agentPath?: string | null
  agent_nickname?: string | null
  agentNickname?: string | null
  agent_role?: string | null
  agentRole?: string | null
}

export type SubAgentSource =
  | string
  | {
      thread_spawn?: SubAgentThreadSpawnSource | null
      threadSpawn?: SubAgentThreadSpawnSource | null
      other?: string | null
    }

export type ThreadSessionSource =
  | ThreadSourceKind
  | {
      custom?: string
      subAgent?: SubAgentSource | null
      sub_agent?: SubAgentSource | null
      [key: string]: unknown
    }

export interface Thread {
  id: string
  /** Set for a subagent's thread. */
  parentThreadId: string | null
  preview: string
  ephemeral: boolean
  /** `legacy` threads give their history only with `thread/read` and `includeTurns`. */
  historyMode?: 'legacy' | 'paginated' | (string & {})
  /** Path to the thread's rollout JSONL on disk, when reported by app-server. */
  path?: string | null
  model: string | null
  /** Model provider key recorded with the thread (for example `'openai'` or `'kettu_<id>'`). */
  modelProvider?: string | null
  reasoningEffort: ReasoningEffort | null
  /** Unix seconds. */
  createdAt: number
  updatedAt: number
  status: ThreadStatus
  cwd: string
  agentNickname: string | null
  agentRole: string | null
  name: string | null
  title?: string | null
  source?: ThreadSessionSource | null
  turns: Turn[]
}

export interface ThreadSettings {
  model: string
  modelProvider: string
  serviceTier: string | null
  approvalPolicy: AskForApproval
  approvalsReviewer: ApprovalsReviewer
  sandbox: SandboxPolicy
  reasoningEffort: ReasoningEffort | null
}

/** What `thread/start`, `thread/resume` and `thread/fork` answer with. */
export interface ThreadResponse extends ThreadSettings {
  thread: Thread
  /** Only `thread/resume` answers with it; absent from older servers. */
  collaborationMode?: CollaborationMode | null
}

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

/** The overrides `thread/start`, `thread/resume` and `thread/fork` take. */
export interface ThreadOverrides {
  model?: string | null
  serviceTier?: string | null
  cwd?: string | null
  approvalPolicy?: AskForApproval | null
  approvalsReviewer?: ApprovalsReviewer | null
  sandbox?: SandboxMode | null
  config?: Record<string, JsonValue> | null
}

export interface ThreadStartParams extends ThreadOverrides {
  ephemeral?: boolean | null
  experimentalRawEvents?: boolean
}

export interface ThreadResumeParams extends ThreadOverrides {
  threadId: string
  excludeTurns?: boolean
}

export interface ThreadForkParams extends ThreadOverrides {
  threadId: string
  /** The last turn the fork keeps, inclusive. */
  lastTurnId?: string | null
  ephemeral?: boolean
  excludeTurns?: boolean
}

export type ThreadSourceKind = 'cli' | 'vscode' | 'exec' | 'appServer' | 'unknown' | (string & {})

export interface ThreadListParams {
  cursor?: string | null
  limit?: number | null
  modelProviders?: string[] | null
  sourceKinds?: ThreadSourceKind[] | null
  cwd?: string | string[] | null
}

export interface ThreadListResponse {
  data: Thread[]
  nextCursor: string | null
}

export interface ThreadItemsListParams {
  threadId: string
  turnId?: string | null
  cursor?: string | null
  limit?: number | null
  sortDirection?: 'asc' | 'desc' | null
}

export interface ThreadItemsListResponse {
  data: { turnId: string; item: ThreadItem }[]
  nextCursor: string | null
}

export interface ThreadReadParams {
  threadId: string
  includeTurns?: boolean
}

export interface ThreadReadResponse {
  thread: Thread
}

export interface ThreadTurnsListParams {
  threadId: string
  cursor?: string | null
  limit?: number | null
  sortDirection?: 'asc' | 'desc' | null
  itemsView?: 'notLoaded' | 'summary' | 'full' | null
}

export interface ThreadTurnsListResponse {
  data: Turn[]
  nextCursor: string | null
}

/** Cuts a paginated thread's history before a turn; the files it changed stay as they are. */
export interface ThreadRevertParams {
  threadId: string
  /** The first turn the cut leaves out, with every later one. */
  beforeTurnId: string
}

export interface ThreadRevertResponse {
  thread: Thread
}

export type TurnStatus = 'completed' | 'interrupted' | 'failed' | 'inProgress'

export interface TurnError {
  message: string
  codexErrorInfo: JsonValue | null
  additionalDetails: string | null
}

export interface Turn {
  id: string
  /** The turn this one runs inside, as a review's own turn runs inside the turn it started. */
  rootTurnId?: string | null
  items: ThreadItem[]
  status: TurnStatus
  error: TurnError | null
}

export type UserInput =
  | { type: 'text'; text: string; text_elements: unknown[] }
  | { type: 'image'; url: string }
  | { type: 'image'; fileId: string }
  | { type: 'localImage'; path: string }
  | { type: 'audio'; url: string }
  | { type: 'localAudio'; path: string }
  | { type: 'skill'; name: string; path: string }
  | { type: 'mention'; name: string; path: string }

export interface TurnStartParams {
  threadId: string
  input: UserInput[]
  approvalPolicy?: AskForApproval | null
  approvalsReviewer?: ApprovalsReviewer | null
  sandboxPolicy?: SandboxPolicy | null
  model?: string | null
  serviceTier?: string | null
  effort?: ReasoningEffort | null
  summary?: 'auto' | 'concise' | 'detailed' | 'none' | null
  collaborationMode?: CollaborationMode | null
}

export interface TurnSteerParams {
  threadId: string
  input: UserInput[]
  expectedTurnId: string
}

export type CommandAction =
  | { type: 'read'; command: string; name: string; path: string }
  | { type: 'listFiles'; command: string; path: string | null }
  | { type: 'search'; command: string; query: string | null; path: string | null }
  | { type: 'unknown'; command: string }

export type PatchChangeKind =
  { type: 'add' } | { type: 'delete' } | { type: 'update'; move_path: string | null }

export interface FileUpdateChange {
  path: string
  kind: PatchChangeKind
  /** The new file for an add, the old one for a delete, a unified diff for an update. */
  diff: string
}

export type CollabAgentStatus =
  'pendingInit' | 'running' | 'interrupted' | 'completed' | 'errored' | 'shutdown' | 'notFound'

export type WebSearchAction =
  | { type: 'search'; query: string | null; queries: string[] | null }
  | { type: 'openPage'; url: string | null }
  | { type: 'findInPage'; url: string | null; pattern: string | null }
  | { type: 'other' }

interface ItemTimes {
  startedAtMs?: number | null
  completedAtMs?: number | null
}

export type ImageGenerationFailure =
  | { type: 'usageLimitExceeded'; limitId: string; resetsAt: number | null }
  | { type?: string; message?: string | null; [key: string]: JsonValue | undefined }
  | string

/** A question of `request_user_input_async`; no options means the user writes the answer. */
export interface AsyncUserInputQuestion {
  title: string
  options: string[] | null
}

export type ThreadItem = ItemTimes &
  (
    | { type: 'userMessage'; id: string; content: UserInput[] }
    | {
        type: 'agentMessage'
        id: string
        text: string
        phase: string | null
        /** `async` for a message the agent sent without ending its turn, such as a question. */
        delivery?: 'async' | null
        questions?: AsyncUserInputQuestion[] | null
      }
    | { type: 'plan'; id: string; text: string }
    | { type: 'reasoning'; id: string; summary: string[]; content: string[] }
    | {
        type: 'commandExecution'
        id: string
        command: string
        cwd: string
        status: 'inProgress' | 'completed' | 'failed' | 'declined'
        commandActions: CommandAction[]
        aggregatedOutput: string | null
        exitCode: number | null
      }
    | {
        type: 'fileChange'
        id: string
        changes: FileUpdateChange[]
        status: 'inProgress' | 'completed' | 'failed' | 'declined'
      }
    | {
        type: 'mcpToolCall'
        id: string
        server: string
        tool: string
        status: 'inProgress' | 'completed' | 'failed'
        arguments: JsonValue
        result: { content: JsonValue[]; structuredContent?: JsonValue | null } | null
        error: { message: string } | null
      }
    | {
        type: 'dynamicToolCall'
        id: string
        tool: string
        arguments: JsonValue
        status: 'inProgress' | 'completed' | 'failed'
        contentItems:
          | (
              | { type: 'inputText'; text: string }
              | { type: 'inputImage'; imageUrl: string }
              | { type: 'inputAudio'; audioUrl: string }
            )[]
          | null
      }
    | {
        type: 'collabAgentToolCall'
        id: string
        tool: string
        status: 'inProgress' | 'completed' | 'failed' | 'interrupted'
        senderThreadId: string
        receiverThreadIds: string[]
        prompt: string | null
        agentsStates: Record<
          string,
          { status: CollabAgentStatus; message: string | null } | undefined
        >
      }
    | {
        type: 'subAgentActivity'
        id: string
        kind: 'started' | 'interacted' | 'interrupted' | 'completed'
        agentThreadId: string
        agentPath: string
      }
    | { type: 'webSearch'; id: string; query: string; action: WebSearchAction | null }
    | { type: 'imageView'; id: string; path: string }
    | {
        type: 'imageGeneration'
        id: string
        status: string
        revisedPrompt: string | null
        failure?: ImageGenerationFailure | null
        result?: string | null
        fileId?: string | null
        savedPath?: string | null
      }
    | { type: 'enteredReviewMode'; id: string; review: string }
    | { type: 'exitedReviewMode'; id: string; review: string }
    | { type: 'contextCompaction'; id: string }
    | { type: 'hookPrompt'; id: string }
    | { type: 'functionCallOutput'; id: string }
    | { type: 'sleep'; id: string; durationMs?: number }
  )

export interface TokenUsageBreakdown {
  totalTokens: number
  /** Includes the cached and cache-written input. */
  inputTokens: number
  cachedInputTokens: number
  cacheWriteInputTokens: number
  outputTokens: number
  reasoningOutputTokens: number
}

export interface ThreadTokenUsage {
  /** The thread's running total. */
  total: TokenUsageBreakdown
  /** The latest request to the model. */
  last: TokenUsageBreakdown
  modelContextWindow: number | null
}

export interface TurnPlanStep {
  step: string
  status: 'pending' | 'inProgress' | 'completed'
}

export interface ReasoningEffortOption {
  reasoningEffort: ReasoningEffort
  description: string
}

export interface ModelServiceTier {
  id: string
  name: string
  description?: string
}

export interface Model {
  id: string
  /** Underlying model slug, which may differ from `id` for aliased or custom entries. */
  model?: string
  displayName: string
  description: string
  hidden?: boolean
  /** The model that replaces this one. */
  upgrade?: string | null
  supportedReasoningEfforts: ReasoningEffortOption[]
  defaultReasoningEffort: ReasoningEffort
  /** Deprecated for `serviceTiers`; still names `fast` or `ultrafast`. */
  additionalSpeedTiers?: string[]
  serviceTiers?: ModelServiceTier[]
  /** Catalog default service tier id for this model, when one is configured. */
  defaultServiceTier?: string | null
  isDefault: boolean
  /** Set by Kettu on a model of the gateway Codex's configuration names. */
  gateway?: GatewayRow
}

export interface ModelListResponse {
  data: Model[]
  nextCursor: string | null
}

export type PlanType = string

export type Account =
  | { type: 'apiKey' }
  | { type: 'chatgpt'; email: string | null; planType: PlanType }
  | { type: 'amazonBedrock' }
  | { type: 'gcp' }

export interface GetAccountResponse {
  account: Account | null
  requiresOpenaiAuth: boolean
}

export type AuthMode = string

export interface RateLimitWindow {
  usedPercent: number
  windowDurationMins?: number | null
  /** Unix seconds. */
  resetsAt?: number | null
}

export interface CreditsSnapshot {
  hasCredits: boolean
  unlimited: boolean
  /** 剩余信用点数/余额字符串（如 `"766.76"`），无余额或无限额时可能为 `null`。 */
  balance: string | null
  /** `/backend-api/wham/usage` 返回的超额耗尽标记（可选）。 */
  overageLimitReached?: boolean | null
}

export interface SpendControlLimitSnapshot {
  /** 消费限额单位（`"usd"` / `"credit"`），旧版 app-server 可能省略。 */
  unit?: string | null
  /** 当前周期限额上限字符串（如 `"5682.00"` 或 `"250000"`）。 */
  limit: string
  /** 当前周期已用额度字符串（如 `"958.26"`）。 */
  used: string
  /** 剩余百分比（0-100）。 */
  remainingPercent: number
  /** 重置时间戳（Unix 秒）。 */
  resetsAt: number | null
}

export interface RateLimitSnapshot {
  limitId: string | null
  limitName: string | null
  /** ChatGPT 后端实时返回的订阅套餐标识，可能缺失或为 null。 */
  planType?: PlanType | null
  primary: RateLimitWindow | null
  secondary: RateLimitWindow | null
  /** 账号信用点数与余额快照（企业版或加购额度账号返回）。 */
  credits?: CreditsSnapshot | null
  /** 企业版个人/工作空间消费上限快照（如每月美元或积分限额）。 */
  individualLimit?: SpendControlLimitSnapshot | null
  /** 后端上报的消费上限触达状态。 */
  spendControlReached?: boolean | null
  /** 后端上报的限额触达类型（如 `workspace_member_usage_limit_reached`）。 */
  rateLimitReachedType?: string | null
  /** `/backend-api/wham/usage` 返回的速率限额是否允许继续请求（可选）。 */
  allowed?: boolean | null
  /** `/backend-api/wham/usage` 返回的速率限额是否已触达（可选）。 */
  limitReached?: boolean | null
}

export interface GetAccountRateLimitsResponse {
  /** Backend permission for ordinary included usage, when supplied by newer app-server versions. */
  ordinaryUsageAllowed?: boolean | null
  rateLimits: RateLimitSnapshot
  rateLimitsByLimitId: Record<string, RateLimitSnapshot | undefined> | null
}

// What Codex's commands use.

export interface SkillMetadata {
  name: string
  description: string
  shortDescription?: string
  path: string
  enabled: boolean
  scope?: 'user' | 'repo' | 'system' | 'admin'
  /** The plugin it came with, by id, when known. */
  pluginId?: string | null
}

export interface SkillsListResponse {
  data: { cwd: string; skills: SkillMetadata[] }[]
}

export type McpServerConnectionStatus =
  | 'notStarted'
  | 'starting'
  | 'connected'
  | 'authenticationRequired'
  | 'failed'
  | 'cancelled'
  | 'disabled'

export interface McpServerStatus {
  name: string
  /** Null when Codex has no connection state, or the server's configuration changed. */
  runtimeStatus: McpServerConnectionStatus | null
  tools: Record<string, unknown>
  /** Set when the server gave no tool list. */
  toolsError: string | null
  authStatus: 'unknown' | 'unsupported' | 'notLoggedIn' | 'bearerToken' | 'oAuth'
}

export interface ListMcpServerStatusResponse {
  data: McpServerStatus[]
  nextCursor: string | null
}

export interface ConfigLayer {
  name?: { type?: string } | null
  disabledReason?: string | null
  config?: {
    approval_policy?: AskForApproval | null
    approvals_reviewer?: ApprovalsReviewer | null
    sandbox_mode?: SandboxMode | null
    service_tier?: string | null
    mcp_servers?: Record<string, JsonValue> | null
    plugins?: Record<string, JsonValue> | null
  } | null
}

export interface ConfigReadResponse {
  config?: {
    approval_policy?: AskForApproval | null
    approvals_reviewer?: ApprovalsReviewer | null
    sandbox_mode?: SandboxMode | null
    service_tier?: string | null
    mcp_servers?: Record<string, JsonValue> | null
    plugins?: Record<string, JsonValue> | null
  } | null
  layers?: ConfigLayer[] | null
}

export interface McpServerStartupNotification {
  /** Null for every thread. */
  threadId: string | null
  name: string
  status: 'starting' | 'ready' | 'failed' | 'cancelled'
  error: string | null
  failureReason?: 'reauthenticationRequired' | null
}

export interface TextPosition {
  /** 1-based line number. */
  line: number
  /** 1-based column number (in Unicode scalar values). */
  column: number
}

export interface TextRange {
  start: TextPosition
  end: TextPosition
}

export interface WarningNotification {
  message: string
  threadId?: string | null
}

export interface DeprecationNoticeNotification {
  summary: string
  details?: string | null
}

export interface ConfigWarningNotification {
  summary: string
  details?: string | null
  path?: string | null
  range?: TextRange | null
  threadId?: string | null
}

export type ReviewTarget =
  | { type: 'uncommittedChanges' }
  | { type: 'baseBranch'; branch: string }
  | { type: 'commit'; sha: string; title: string | null }
  | { type: 'custom'; instructions: string }

export interface ReviewStartResponse {
  turn: Turn
  reviewThreadId: string
}

export type ThreadGoalStatus =
  'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete'

export interface ThreadGoalSetResponse {
  goal: { threadId: string; objective: string; status: ThreadGoalStatus }
}

// Requests the server sends.

export type CommandExecutionApprovalDecision =
  | 'accept'
  | 'acceptForSession'
  | { acceptWithExecpolicyAmendment: { execpolicy_amendment: string[] } }
  | { applyNetworkPolicyAmendment: { network_policy_amendment: NetworkPolicyAmendment } }
  | 'decline'
  | 'cancel'

export interface NetworkPolicyAmendment {
  host: string
  action: 'allow' | 'deny'
}

export interface AdditionalPermissions {
  network?: { enabled?: boolean | null } | null
  fileSystem?: { read?: string[] | null; write?: string[] | null } | null
}

export interface CommandExecutionRequestApprovalParams {
  threadId: string
  turnId: string
  itemId: string
  reason?: string | null
  networkApprovalContext?: { host: string; protocol: string } | null
  command?: string | null
  cwd?: string | null
  commandActions?: CommandAction[] | null
  additionalPermissions?: AdditionalPermissions | null
  proposedExecpolicyAmendment?: string[] | null
  proposedNetworkPolicyAmendments?: NetworkPolicyAmendment[] | null
  availableDecisions?: CommandExecutionApprovalDecision[] | null
}

export type FileChangeApprovalDecision = 'accept' | 'acceptForSession' | 'decline' | 'cancel'

export interface FileChangeRequestApprovalParams {
  threadId: string
  turnId: string
  itemId: string
  reason?: string | null
  grantRoot?: string | null
}

export interface PermissionsRequestApprovalParams {
  threadId: string
  turnId: string
  itemId: string
  cwd: string
  reason: string | null
  permissions: AdditionalPermissions
}

export interface PermissionsRequestApprovalResponse {
  permissions: AdditionalPermissions
  scope: 'turn' | 'session'
  strictAutoReview?: boolean
}

export interface ToolRequestUserInputQuestion {
  id: string
  header: string
  question: string
  isOther: boolean
  isSecret: boolean
  options: { label: string; description: string }[] | null
}

export interface ToolRequestUserInputParams {
  threadId: string
  turnId: string
  itemId: string
  questions: ToolRequestUserInputQuestion[]
}

export interface ToolRequestUserInputResponse {
  answers: Record<string, { answers: string[] }>
}

export type McpServerElicitationRequestParams = {
  threadId: string
  turnId: string | null
  serverName: string
} & (
  | { mode: 'url'; _meta: JsonValue | null; message: string; url: string; elicitationId: string }
  | {
      mode: 'form' | 'openai/form' | 'openaiForm'
      _meta: JsonValue | null
      message: string
      requestedSchema: JsonValue
    }
  | { mode: 'openai/userVerification'; _meta: JsonValue | null; title: string; description: string }
)

export interface McpServerElicitationRequestResponse {
  action: 'accept' | 'decline' | 'cancel'
  content: JsonValue | null
  _meta: JsonValue | null
}

export interface PluginInterface {
  displayName: string | null
  shortDescription: string | null
  developerName: string | null
  category: string | null
  websiteUrl: string | null
  /** Absolute paths into the installed plugin package; absent before Codex 0.16x. */
  logo?: string | null
  logoDark?: string | null
}

export interface PluginSummary {
  id: string
  name: string
  version: string | null
  localVersion: string | null
  source: { type: 'local' | 'git' | 'npm' | 'remote' }
  installed: boolean
  enabled: boolean
  installPolicy: 'NOT_AVAILABLE' | 'AVAILABLE' | 'INSTALLED_BY_DEFAULT'
  availability: 'AVAILABLE' | 'DISABLED_BY_ADMIN'
  interface: PluginInterface | null
}

export interface PluginMarketplaceEntry {
  name: string
  /** The marketplace's file; null for a catalog only the remote service has. */
  path: string | null
  interface: { displayName: string | null } | null
  plugins: PluginSummary[]
}

export interface PluginListResponse {
  marketplaces: PluginMarketplaceEntry[]
  marketplaceLoadErrors: { marketplacePath: string; message: string }[]
  featuredPluginIds: string[]
}
