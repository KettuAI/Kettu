// A connection to a running agent, whatever protocol it speaks, and the Kettu types that cross
// it. The session, agent and report code use only this; each protocol's driver implements it.

import type {
  AgentAccount,
  ContextBreakdown,
  ModelProvider,
  PlanLimit,
  PromptCapabilities,
  ProviderBalance,
  SessionBranchesResult,
} from '@shared/agent-host'
import type { ContextEstimates } from '@shared/context'
import type { WorkflowPermissionMode } from '@shared/permission-modes'
import type {
  ConfigOption,
  DeclaredHook,
  FormValues,
  InterSessionKind,
  PendingElicitation,
  PendingPermission,
  PendingQuestion,
  QuestionAnswer,
  SessionUsage,
  SideChatStep,
  StopReason,
  TokenTotals,
  ToolAutoReview,
  UserContent,
} from '@shared/thread'
import type { GatewayModelList } from './agent-gateway/listing'
import type { Shell } from './command-safety'
import type { AgySuggestMode, CodexSuggestMode } from './next-message'
import type { MarkerSuggestStatus } from './next-message-marker'
import type { SessionProviderLaunchSpec } from './providers/adapters'
import type { MapperContext, MapperOutput } from './session-updates'

export interface PermissionRequest {
  toolCallId: string
  toolEntryId: string
  /** Adds or updates the tool entry the request belongs to. */
  output: MapperOutput
  options: PendingPermission['options']
  /** An ask's questions, answered together; `options` then serves a client that lacks them. */
  questions?: PendingQuestion[]
  /** The card shows all of `questions` at once, instead of one at a time. */
  questionsTogether?: true
  /**
   * Only the user may answer this: no mode, scope or Bot does, no saved allow either, and the card
   * offers none.
   */
  mustAsk?: true
  /** A plan to approve, as Markdown; the host numbers it among the session's plans. */
  plan?: string
  /** An MCP server's request: a form, answered with its values, or a page to open. */
  elicitation?: PendingElicitation
  /** The shell a command runs in, when it is not a POSIX one. */
  shell?: Shell
  /** 权限卡片风险等级：高危或破坏性操作显式标红并禁止永久放行。 */
  risk?: 'safe' | 'risky' | 'destructive'
  /** 面向用户的拦截原因说明（例如 Auto 模式下解释为何需要审批）。 */
  reason?: string
  /** Upstream auto-review approval metadata (e.g. Antigravity CLI 1.5.25+ `autoReview`). */
  autoReview?: ToolAutoReview
  /**
   * Authoritative MCP origin when this permission request is for a concrete MCP tool call
   * (used for Bot-level persistent MCP tool authorization across harnesses). Null when the call
   * has no single configured server: no lasting grant is offered or applied.
   */
  mcpTool?: { server: string; tool: string; rawInput?: unknown } | null
  /** The agent's own name of the tool, from an agent whose names say more than its kind. */
  toolName?: string
  /** The call starts a subagent in a worktree of its own. */
  isolated?: true
  /**
   * The agent does not wait for the answer, so its turn goes on or ends and the card stays until
   * the user answers it or the session closes.
   */
  nonBlocking?: true
  /** True when the adapter already passed this request through `checkPermissionPlugin`. */
  pluginChecked?: true
  /** The agent says the work that asks is running, so it is no leftover of an old history. */
  running?: true
  /** A plugin wants the user asked before the tool runs, so no permission mode answers it. */
  askedByPlugin?: true
}

/**
 * What became of a tool shown to plugins before it ran: the user approved it when one had them
 * asked, or it does not run and the agent reads `stop` instead.
 */
export type ToolStop = { stop: string } | { approved: true }

/** `note` is set only for an option that takes one, and only when the user wrote something. */
export type PermissionAnswer =
  | { optionId: string; note?: string }
  | { answers: QuestionAnswer[] }
  | { values: FormValues }
  | { unsupported: string }
  | 'cancelled'

/** Error thrown by question-card bridges when interactive prompts are unavailable in the current turn. */
export class UnsupportedQuestionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnsupportedQuestionError'
  }
}

/** An answer that picks an option, which is all a request without questions or a form gets. */
export type OptionAnswer = { optionId: string; note?: string } | 'cancelled'

export function optionAnswer(answer: PermissionAnswer): OptionAnswer {
  return answer === 'cancelled' || 'optionId' in answer ? answer : 'cancelled'
}

/** An unsent message an agent took back from its own queue: plain text, or structured content/images. */
export type RequeuedMessage =
  | string
  | {
      text: string
      images?: readonly PromptImageBlock[]
      content?: readonly UserContent[]
    }

/** What a live session gives the connection; Kettu types only. */
export interface SessionTarget {
  context(): MapperContext
  apply(output: MapperOutput): void
  /** Resolves with the user's answer; rejects with `signal.reason` once the agent withdraws it. */
  requestPermission(request: PermissionRequest, signal: AbortSignal): Promise<PermissionAnswer>
  /** 当前会话是否存在订阅 `session.permissionRequested` 预检钩子的插件（用于 0 开销跳过未装插件会话）。 */
  hasPermissionPlugins?(): boolean
  /**
   * 在自动放行前执行已安装插件的权限预检钩子（PLUG-7）：此处只返回拒绝；批准仅在请求将展示给用户时生效。
   * 未被插件拒绝时返回 null，被拒绝时记录插件拒绝条目并返回拒绝答复。
   */
  checkPermissionPlugin?(
    request: PermissionRequest,
    signal: AbortSignal,
  ): Promise<PermissionAnswer | null>
  /** Whether a plugin looks at every tool before it runs, so nothing is worked out when none does. */
  hasToolPlugins?(): boolean
  /**
   * Shows a tool about to run to those plugins, whether or not it needs a permission; null lets it
   * go on as it would. Only the agents in `TOOL_STOP_AGENTS` can wait for it.
   */
  beforeTool?(request: PermissionRequest, signal: AbortSignal): Promise<ToolStop | null>
  /**
   * Sends `text` as the user's own message, such as the note that sends a plan back: at once when
   * the session can start a turn, else behind its queue. With `approval`, the message is the
   * answer a card already shows, such as a plan's approval, which the thread does not draw. With
   * `now`, a running turn takes it as it takes a steered message instead of after it ends.
   */
  send(text: string, options?: { approval?: true; now?: true }): void
  /**
   * Puts messages the agent took back unsent from a queue of its own, as on a stop, at the front
   * of the session's queue, paused, as a stopped turn leaves it.
   */
  requeue?(items: readonly RequeuedMessage[]): void
  /** The permission mode the settings start the agent's new sessions in, or null for none. */
  startMode(): string | null
  /**
   * The text of a file the agent keeps for this session in its own folder, such as agy's plan;
   * null when it cannot be read there.
   */
  readAgentFile?(path: string): Promise<string | null>
  /**
   * The text of a file in the folder the session works in, read as the Files pane reads one; null
   * when it lies elsewhere, is not there or is not text.
   */
  readProjectFile?(path: string): Promise<string | null>
  /**
   * 查询宿主是否已经登记或持久化了指定 `acpSessionId` 对应的子代理（即使它当前已从活跃内存卸载）。
   */
  hasSubagent?(acpSessionId: string): boolean
  /**
   * 在向父进程重新加载历史子代理前，按需将该子代理从本地持久化存储恢复到活跃内存并注册目标，
   * 确保增量更新接续既有历史位置且不重复回放旧消息。
   */
  prepareSubagent?(acpSessionId: string): Promise<void>
}

export interface ConnectionHooks {
  traffic(direction: 'in' | 'out', message: unknown): void
  account(account: AgentAccount): void
  /** The account's balances read alongside its plan limits (such as Codex credits). */
  balances?(balances: ProviderBalance[]): void
  /**
   * Reports Codex credit availability from rate-limit reads or rolling updates.
   * Omitted on sparse updates that carry no credit metadata.
   */
  codexCredits?(state: 'available' | 'unavailable', observedAt: number): void
  /** The providers an agent that signs in to each one itself lists models from (Pi). */
  modelProviders?(providers: ModelProvider[]): void
  /** The models of the gateway the agent's own configuration names; null leaves the agent's own. */
  gatewayModels?(): Promise<GatewayModelList | null>
  /**
   * The sign-in method an answer shows, for an agent that names it only that way, such as Google
   * Antigravity by its plan; null when the answer shows none.
   */
  signInShown?(method: string | null): void
  authState?(state: 'authenticated' | 'unauthenticated' | 'not_required' | 'unknown'): void
  /** Something the agent sent that Kettu does not use. */
  ignored(sessionId: string | null, what: string): void
  /** The agent refused its signed-in account as one its vendor moved to another harness. */
  accountRefused?(): void
  /**
   * Whether the agent's account currently has busy sessions that make spawning auxiliary CLI
   * probes (e.g. `agy -p /skills`) unsafe.
   */
  isBusy?(): boolean
  /** Requests to the agent's own MCP servers, through its proxy. */
  fetch?: typeof globalThis.fetch
  /** Plan limits observed passively from an in-session report (e.g. `agy acp` `/usage`). */
  limitsObserved?(limits: PlanLimit[], now: number): void
  /** Observed an administrator-managed quota summary with no numeric buckets (e.g. Workspace Team `/usage`). */
  limitsAdminManaged?(now: number): void
  /**
   * Called when a shared agent process is confirmed unresponsive (for example, a liveness probe
   * timed out while a control-plane RPC stayed wedged) and should be terminated and replaced.
   * Returns whether that was done; a report nothing acted on is made again.
   */
  unresponsive?(reason: string): boolean
  /**
   * Called when an agent reports a likely network/proxy stall (for example, Codex `account/read`
   * stalling while the process itself stays responsive), prompting a system proxy refresh.
   */
  networkTrouble?(): void
  /** Codex refused to resume a thread that another process has loaded; who does is only logged. */
  threadHeld?(threadId: string, codexHome: string): void
  log(level: 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>): void
}

export interface AuthMethodInfo {
  id: string
  name: string
  description?: string
  type: 'agent' | 'terminal' | 'env'
  envVars?: { name: string; optional: boolean }[]
  /** The program a terminal sign-in runs, when the agent names it instead of deriving it. */
  command?: string
  args: string[]
  env: Record<string, string>
}

/** The client a sign-in runs for: where a page the agent hands over opens, and its Cancel. */
export interface SignInClient {
  /** Opens the agent's sign-in page on the client that asked, a web address only. */
  openLink(url: string): void
  signal: AbortSignal
}

/** How an agent's session titles arrive: as `session_info_update`, or only through `session/list`. */
export type OwnTitles = 'sent' | 'listed'

export interface AgentInit {
  /** The version of its protocol the agent answered with, where the protocol has one. */
  protocolVersion?: number
  name: string | null
  version: string | null
  capabilities: {
    loadSession: boolean
    listSessions: boolean
    /** Can list sessions across every folder when `listSessions` receives a null `cwd`. */
    listAllSessions?: boolean
    resumeSession: boolean
    closeSession: boolean
    deleteSession: boolean
    /** Syncs session archive/unarchive state with the upstream agent (e.g. Codex `thread/archive`). */
    archiveSession?: boolean
    /** Syncs session title changes with the upstream agent (e.g. Codex `thread/name/set`). */
    renameSession?: boolean
    forkSession: boolean
    /** A fork up to a message, which only some adapters take, outside ACP. */
    forkAtMessage: boolean
    /** How its own session titles arrive, or null when Kettu writes one. */
    ownTitles: OwnTitles | null
    logout: boolean
    authStatus?: boolean
    /** Messages sent into a running turn. */
    steering: boolean
    /**
     * Takes `quiet` steers: the agent reads one at its next step, the running tool goes on, and one
     * left unread when the turn ends or is stopped starts nothing.
     */
    quietSteering?: boolean
    /** Reads a `betweenSteps` steer at its next step, where the others would stop or move work. */
    stepSteering?: boolean
    /** Can answer a mid-turn steer quickly without interrupting the active step. */
    quickReply?: boolean
    /** Cuts a session's conversation before a turn, for an edit from a message. */
    rewind?: boolean
    /** The cut also takes back the files the agent changed since, staged as the edit goes back. */
    rewindFiles?: boolean
    /** Browses and switches native branches inside a single session (Pi). */
    branches?: boolean
    /** Grants extra directories outside `cwd` when opening or resuming a session. */
    additionalDirectories?: boolean
    /** MCP servers over HTTP, which the artifacts service needs. */
    mcpHttp: boolean
    /** MCP servers over the older SSE transport. */
    mcpSse: boolean
    /** MCP servers the agent starts as programs and talks to over stdio. */
    mcpStdio: boolean
    prompt: PromptCapabilities
  }
  authMethods: AuthMethodInfo[]
  /**
   * Initial session config options advertised directly in `initialize._meta` (such as Grok's
   * `_meta.modelState`), usable when hidden-session probing is unavailable.
   */
  initialConfig?: ConfigOption[]
  /**
   * Per-model `thought_level` options advertised directly in `initialize._meta` (such as Grok's
   * `_meta.modelState.availableModels[*]._meta.reasoningEfforts`); `null` marks a model known to
   * offer no effort levels.
   */
  initialModelLevels?: Record<string, ConfigOption | null>
  /** The capabilities as the agent sent them, for diagnostics. */
  raw: unknown
}

export interface SessionSetup {
  config: ConfigOption[]
  /** The version of the harness's program that runs the session, when the agent says. */
  harnessVersion?: string
  /**
   * Per-model `thought_level` options reported up front for every listed model (e.g. Claude
   * Code's `init.models`); `null` marks a model known to offer no effort levels.
   */
  modelLevels?: Record<string, ConfigOption | null>
  /**
   * Per-model speed tier options (`fast-mode` / `service-tier`) reported up front for every
   * listed model (e.g. Codex's `model/list`); `null` marks a model known to offer no speed tiers.
   */
  modelSpeeds?: Record<string, ConfigOption | null>
  /**
   * Model provider key reported by the agent for this session (for example, Codex's
   * `modelProvider`, such as `'openai'` or `'kettu_<id>'`).
   */
  modelProvider?: string
  /**
   * Set when loading or resuming a session whose recorded model was deleted fell back to another
   * model or a local history replay without attaching a live remote session.
   */
  modelFallback?: {
    missingModel: string
    fallbackModel: string | null
    /** True when history was loaded locally without attaching a live remote session. */
    detached?: true
  }
}

/** A session the agent opened, with its own id for it. */
export interface OpenedSession extends SessionSetup {
  sessionId: string
  /** The ids of the prompts copied into a fork, by the ids they had, where the fork gave them new ones. */
  refs?: Record<string, string>
}

export interface ListedSession {
  /** The agent's own id for the session. */
  sessionId: string
  title: string | null
  updatedAt: string | null
  cwd: string
}

export type AgentErrorKind = 'auth_required' | 'agent_error' | 'closed'

/** A request to the agent that failed, in Kettu's terms. */
export class AgentRequestError extends Error {
  constructor(
    readonly kind: AgentErrorKind,
    message: string,
    readonly code: number | null = null,
    readonly data?: unknown,
    /** Existing notice entry id already emitted for this failure, for in-place upgrade in failTurn. */
    readonly noticeId: string | null = null,
  ) {
    super(message)
    this.name = 'AgentRequestError'
  }
}

/**
 * The agent's own history does not hold the prompt a rewind names — either it never reached the
 * agent (for example, a turn that failed before being recorded) or history changed outside Kettu.
 */
export class RewindPointMissingError extends AgentRequestError {
  constructor(message: string, code: number | null = null, data?: unknown) {
    super('agent_error', message, code, data)
    this.name = 'RewindPointMissingError'
  }
}

/**
 * Upstream refused `session/fork` because this conversation has invoked subagents.
 */
export class ForkSubagentUnsupportedError extends AgentRequestError {
  constructor(message: string, code: number | null = null, data?: unknown) {
    super('agent_error', message, code, data)
    this.name = 'ForkSubagentUnsupportedError'
  }
}

/**
 * The agent cannot rewind this conversation due to an upstream session-level limitation
 * (for example, an Antigravity conversation that has invoked subagents cannot be forked).
 */
export class RewindUnsupportedError extends AgentRequestError {
  constructor(
    message: string,
    readonly reason: 'subagent' = 'subagent',
    code: number | null = null,
    data?: unknown,
  ) {
    super('agent_error', message, code, data)
    this.name = 'RewindUnsupportedError'
  }
}

/** Optional per-question model, reasoning effort, and fast-mode overrides for side chat. */
export interface SideQuestionOverrides {
  /** Optional model override (unset follows the session's model or target agent default). */
  model?: string | null
  /** Optional reasoning effort override (unset follows the session's effort or target default). */
  effort?: string | null
  /** Optional fast-mode override (unset follows the session's fast mode or target default). */
  fast?: boolean | null
  /** Optional Model API provider launch spec injected for hidden/forked side-chat sessions. */
  providerLaunch?: SessionProviderLaunchSpec
}

/** A side question as a connection answers it. */
export interface SideQuestion extends SideQuestionOverrides {
  /** The question, with the passage it is about quoted before it. */
  question: string
  /** Optional image blocks attached to the side question. */
  images?: readonly PromptImageBlock[]
  /** The earlier questions and answers of the same side chat, oldest first. */
  history: readonly { question: string; answer: string }[]
  /**
   * The options the session opened with, for a fork that keeps its tools so that its prompt
   * stays the session's and reads its cache.
   */
  options?: SessionOptions
  /**
   * Lightweight mode for ephemeral background forks (such as next-message suggestions): lowers
   * reasoning effort to the lowest supported tier and forces the standard service tier on the fork
   * without mutating parent session settings.
   */
  lightweight?: boolean
}

/** Live steering handle for an actively running side-chat turn (e.g., Codex fork thread). */
export interface SideTurnSteerHandle {
  /**
   * Steers supplemental guidance directly into the running side-chat turn.
   * Returns `'promptRequired'` when no active turn can receive steering.
   */
  steer(text: string, images?: readonly PromptImageBlock[]): Promise<'injected' | 'promptRequired'>
}

export interface SideAnswerEvents {
  /** The whole answer so far, each time it grows. */
  text(answer: string): void
  step(step: SideChatStep): void
  /** Exposes the active turn's live steer handle when ready, and clears it with null on exit. */
  steerHandle?(handle: SideTurnSteerHandle | null): void
}

export interface SideAnswer {
  /** The hidden session that answered, when it had one of its own. */
  sessionId?: string
  text: string
  /** True when the agent gave a note in place of an answer. */
  synthetic: boolean
  /** What answering it took, where the agent reports it. */
  tokens?: TokenTotals | null
  model?: string | null
  /** Per-model token breakdown when multiple models participated in the turn. */
  models?: ModelTokens[]
  /** End-to-end wall-clock duration of the request in milliseconds. */
  durationMs?: number | null
  /** Subprocess cold-start / handshake duration in milliseconds, when applicable. */
  coldStartMs?: number | null
  /** Wall-clock duration spent opening the fork session in milliseconds. */
  forkOpenMs?: number | null
  /** Wall-clock duration spent collecting the turn response in milliseconds. */
  collectDurationMs?: number | null
}

/** The agent's version has no side question of its own, so another way must answer. */
export class SideQuestionUnsupported extends Error {
  constructor(message = 'This version of the agent has no side questions') {
    super(message)
    this.name = 'SideQuestionUnsupported'
  }
}

/** Where an edit from a message cuts the agent's own session: before the prompt of the message. */
export interface RewindPoint {
  /** The agent's own id for the prompt, as `prompt` reported it; null for one sent before that. */
  ref: string | null
  /** The message's text, which an agent falls back to when it cannot find the id. */
  text: string
  /** 1-based, among the session's user messages up to it whose text holds the same. */
  occurrence: number
  /** True when this prompt is the first user turn in the current underlying agent session. */
  isFirst?: boolean
  /**
   * Native fork point of the latest completed agent reply before this prompt, for agents that
   * rewind via per-turn `session/fork` (e.g. Antigravity 1.5.28+). Null when prior turns exist in
   * the current underlying session without a native message anchor.
   */
  previousForkPoint?: ForkPoint | null
}

/** The agent's session an edit from a message carries on in. */
export interface RewoundSession {
  /** The same one, a new one holding only what came before, or '' when nothing came before. */
  sessionId: string
  /** The ids of the prompts kept, by the ids they had, where the cut gave them new ones. */
  refs?: Record<string, string>
}

/** The agent message a fork ends at. */
export interface ForkPoint {
  messageId: string // the agent message's own id
  text: string // its text, which an agent falls back to when it cannot find the id
  occurrence: number // 1-based, among the agent messages up to it with the same text
}

/**
 * An MCP server a session gets: Kettu's artifacts service over HTTP, or one the Marketplace
 * installed, over streamable HTTP, SSE or a program the agent starts.
 */
export type McpServer =
  | {
      type: 'http' | 'sse'
      name: string
      url: string
      headers: { name: string; value: string }[]
      /** Tools of the server that an agent runs without asking, where its own settings can say so. */
      autoAllow?: string[]
      /** 仅在 Auto 权限模式下自动放行的可回滚内置工具（不涉及不可逆破坏操作）。 */
      autoModeAllow?: string[]
      /**
       * Tools to declare eagerly (`direct`) when a harness defaults the server to deferred
       * exposure (e.g. Pi). Omitted when the harness uses its own default set.
       */
      directTools?: string[]
      /** A paragraph for the agent's own instructions, where it takes one. */
      prompt?: string
      /** Holds a token or a value from the key store, so it must never reach a command line. */
      secret?: boolean
      /** Servers of the agent's own configuration this one stands in for, off for the session. */
      replaces?: string[]
    }
  | {
      type: 'stdio'
      name: string
      command: string
      args: string[]
      env: { name: string; value: string }[]
      /** Tools of the server that an agent runs without asking, where its own settings can say so. */
      autoAllow?: string[]
      /** Reversible built-in tools allowed automatically in Auto permission mode. */
      autoModeAllow?: string[]
      /** A paragraph for the agent's own instructions, where it takes one. */
      prompt?: string
      secret?: boolean
      replaces?: string[]
    }

/** A content block of a prompt, as Kettu sends it; each protocol converts it for its wire. */
export type PromptBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; mimeType: string; data: string; uri?: string }
  | { type: 'audio'; mimeType: string; data: string; uri?: string }
  | { type: 'resource_link'; uri: string; name: string; mimeType?: string; size?: number }
  | {
      type: 'resource'
      resource:
        | { uri: string; mimeType: string; text: string }
        | { uri: string; mimeType: string; blob: string }
    }

/** An image content block carried in a prompt or side-chat turn. */
export type PromptImageBlock = Extract<PromptBlock, { type: 'image' }>

export function promptBlocks(content: readonly UserContent[]): PromptBlock[] {
  // What a mentioned item adds is read as the message is sent, and goes as blocks of its own.
  const own = content.filter((item) => item.type !== 'ref' || item.ref.kind !== 'plugin')
  return own.map((item): PromptBlock => {
    // A command of Kettu's goes as the message it expands to.
    if (item.type === 'text') return { type: 'text', text: item.command?.sent ?? item.text }
    const ref = item.ref
    switch (ref.kind) {
      case 'image':
        // The host reads a stored image's bytes and sends them itself; never reached without.
        return 'data' in ref
          ? { type: 'image', mimeType: ref.mimeType, data: ref.data }
          : { type: 'text', text: ref.mimeType }
      case 'link':
        return { type: 'resource_link', uri: ref.uri, name: ref.name }
      case 'terminal':
        return { type: 'text', text: terminalNotice(ref.terminalId, ref.name) }
      case 'page':
        return { type: 'text', text: pageNotice(ref.name) }
      case 'device':
        return { type: 'text', text: deviceNotice(ref.deviceId, ref.name) }
      // The host turns attachments into images and links before a prompt goes; never reached.
      case 'attachment':
        return { type: 'text', text: ref.attachment.name }
      // Only agents send sounds and clips, so no prompt carries one; never reached.
      case 'audio':
      case 'video':
        return { type: 'text', text: ref.mimeType }
      // Left out above; never reached.
      case 'plugin':
        return { type: 'text', text: ref.name }
      default:
        return { type: 'text', text: ref.label }
    }
  })
}

/** What the agent reads where the user referenced a terminal of the session. */
export function terminalNotice(terminalId: string, name: string): string {
  return `[The user shares their terminal "${name}" with you, id ${terminalId}: read its output with terminal_read, and carry on in it with terminal_input.]`
}

/** What the agent reads where the user referenced a tab of the session's browser. */
export function pageNotice(title: string): string {
  return `[The user shares their browser tab "${title}" with you: find it with browser_tabs and select it to work in it.]`
}

/** What the agent reads where the user referenced a mobile device of the session. */
export function deviceNotice(deviceId: string, name: string): string {
  return `[The user shares the device "${name}" with you, id ${deviceId}: use it with the device tools.]`
}

/** What an agent using Kettu's `read_skill` tool reads when the prompt selects Kettu skills. */
export function skillNotice(names: readonly string[]): string {
  if (names.length === 1) {
    return `[The user selected the skill "${names[0]}": read it with read_skill before continuing.]`
  }
  const list = names.map((name) => `"${name}"`).join(', ')
  return `[The user selected these skills: ${list}. Read each one with read_skill before continuing.]`
}

/** A message of the conversation before an agent took a session over, as it is carried to it. */
export interface HistoryMessage {
  role: 'user' | 'assistant'
  text: string
}

/** A turn's tokens for one model, as the agent names it. */
export interface ModelTokens {
  model: string
  tokens: TokenTotals
}

export interface PromptResult {
  stopReason: StopReason
  tokens: TokenTotals | null
  models: ModelTokens[]
  /** Provider turn identifier for the completed turn, when reported (e.g. Codex turn id). */
  turnId?: string
  /** Next-message suggestion extracted from a hidden reply-tail marker (`<!--kettu-next: ...-->`). */
  markerSuggestion?: { text: string | null; status: MarkerSuggestStatus }
}

/** One-shot next-message sample returned natively by an agent (e.g. Codex `thread/sample`). */
export interface SampleNextMessageResult {
  text: string | null
  sourceTurnId?: string
  tokens?: TokenTotals | null
  model?: string | null
}

/** Text, token usage, model, and timing collected from a single hidden turn. */
export interface CollectedTurn {
  texts: string[]
  tokens: TokenTotals | null
  model: string | null
  /** Per-model token breakdown when the adapter reports per-model totals. */
  models?: ModelTokens[]
  /** Total wall-clock duration of the collect turn in milliseconds. */
  durationMs: number
  /** Subprocess cold-start / handshake duration in milliseconds, when a fresh process started. */
  coldStartMs?: number | null
}

/** An assistant reply part stored by the agent for its latest turn, used for crash reconciliation. */
export interface LatestTurnReply {
  /** Deterministic entry id suffix (e.g. OpenCode message part key), or null when unnamed. */
  messageKey: string | null
  /** Full assistant reply markdown stored by the agent. */
  markdown: string
  /** Optional timestamp (ms) recorded by the agent for this message. */
  at?: number
  /** User prompt text that opened the turn on the agent, when known, for alignment checks. */
  promptText?: string | null
}

/** The steering of an agent that reads every message between two steps, once its version does. */
export const steersInEveryWay = (
  on: boolean,
): { steering: boolean; quietSteering: boolean; stepSteering: boolean } => ({
  steering: on,
  quietSteering: on,
  stepSteering: on,
})

/** Per-send options for `prompt` and `steer`. */
export interface PromptOptions {
  /**
   * True for inter-session messages and child completion reports so harnesses skip local slash
   * command interception and apply inter-session wire handling.
   */
  interSession?: boolean
  /**
   * Delivery semantics when `interSession` is true:
   * - `'notification'` (default when omitted): passive child completion reports and non-directive
   *   notifications; Codex wraps text inputs in `<subagent_notification>` so they stay contextual
   *   fragments inside the active user turn.
   * - `'directive'`: active follow-up task instructions (e.g. `send_message`), sent unwrapped on
   *   Codex as authoritative user-turn boundaries so context compaction preserves them instead of
   *   subordinating them to round 1.
   */
  interSessionKind?: InterSessionKind
  /**
   * Original structured user content (carrying sent attachment/blob references) for steered
   * messages so a driver that returns unconsumed items from its own queue can restore them
   * without collapsing attachments to plain text.
   */
  requeueContent?: readonly UserContent[]
  /** A note for the agent alone, which no user sees; only with the `quietSteering` capability. */
  quiet?: boolean
  /**
   * The message stops nothing the agent does: it reads it between two steps. Sent into work under
   * way only to agents with the `stepSteering` capability.
   */
  betweenSteps?: true
  /**
   * Called as the agent takes a `betweenSteps` or `quickReply` message, by those that can tell
   * when they read it: resolves false when a stop or the end of the agent's process came before
   * that.
   */
  read?(read: Promise<boolean>): void
  /**
   * Ask the agent to send an immediate short reply without interrupting the running step, then
   * handle this message at the next step. Falls back to an ordinary steer when the running session
   * does not advertise support.
   */
  quickReply?: true
  /**
   * Called synchronously during `steer` with the agent's message ref (e.g. Claude Code's user
   * message uuid) when the steer was actually dispatched in non-interrupting quick-reply mode.
   */
  onQuickReplySent?(ref: string): void
}

/** What Kettu opens a session no thread shows for. */
export type HiddenPurpose =
  'options' | 'limits' | 'context' | 'titles' | 'sample' | 'side' | 'suggest'

/** How a session is opened, loaded, resumed or forked. */
export interface SessionOptions {
  resolveClaudeCwd?(canonical: string): Promise<string>
  mcpServers?: readonly McpServer[]
  /** Folders whose subfolders are skills Kettu adds, for an agent that takes extra skill roots. */
  skillRoots?: readonly string[]
  /** Plugin folders Kettu adds, for an agent that loads local plugins. */
  localPlugins?: readonly string[]
  /**
   * Skill folders Kettu linked into the user's own skill folders for the terminal, which this
   * session's project is not to get: Claude Code and Codex turn them off for the session.
   */
  skillsOff?: readonly string[]
  /**
   * The session's Bot takes nothing the user installed on the computer: the agent leaves out the
   * skills and servers of the user's own configuration, as far as its harness can. The project's
   * own stay.
   */
  leaveOwnOut?: true
  /** Set for a session Kettu opens for itself, which no thread shows and nobody sees. */
  hidden?: HiddenPurpose
  /**
   * The user let the folder's own settings for this agent's harness apply, which the harness then
   * loads; without it, a harness Kettu can hold them for starts the session without them.
   */
  projectTrusted?: true
  /**
   * The names of the MCP servers the folder's own files declare for this harness, which it must
   * not start itself: Kettu runs those the user let start and hands them in `mcpServers`.
   */
  projectServers?: readonly string[]
  /** The user's answers about the hooks the folder declares itself; without it none run. */
  projectHooks?: ProjectHooksGate
  /**
   * Kettu's memory, set while it is on: an agent with `ownInstructions` puts `text` in the
   * session's own instructions, and every agent turns its harness's own memory off.
   */
  memory?: SessionMemory
  /**
   * The session's own instructions get nothing of Kettu's: its guide and memory go ahead of its
   * prompts, as for a session whose agent recorded its instructions outside Kettu.
   */
  promptAhead?: boolean
  /**
   * The instructions of the role the session started as, in the block Kettu's guide stands in:
   * handed over the way the guide and memory are, and ahead of its prompts in the cases they are.
   */
  role?: string
  /** Multi-directory workspace context block injected alongside Kettu's guide, memory, and role. */
  workspace?: string
  /** Bot main conversation context block (role, memory, authorized targets, active work). */
  botContext?: string
  /** Extra authorized directories outside `cwd` granted to this session. */
  additionalDirectories?: readonly string[]
  /** Remote session ID carried by a Tier B imported session (for example ZCode `zcodeSid`). */
  importedRemoteSessionId?: string
  /**
   * Kettu's guide and memory worded for an agent with `systemPromptAppend`, which adds them to the
   * system prompt of a session it starts; the agent keeps them with the session, so only
   * `newSession` takes it.
   */
  systemPromptAppend?: string
  /**
   * The session starts in full access, for an agent that takes it only as its process starts:
   * agy's flag, which would otherwise cost a restart right after `session/new`.
   */
  fullAccess?: boolean
  /**
   * Explicit permission mode override chosen by Kettu (for example from Settings > Agents,
   * an explicit user/session pick, or a restricted routine/Bot/sub-session ceiling). When
   * omitted on a non-enforced session, harnesses such as Codex follow their own local
   * configuration instead of overriding it with a hardcoded default.
   */
  initialMode?: string
  /**
   * Explicit initial model override when creating a fresh thread (for example when renewing a
   * Codex thread onto a newly selected model so `thread/start` opens directly on that model).
   */
  initialModel?: string
  /** Ask the agent for a guess at the user's next message after each turn, where it offers one. */
  suggestions?: boolean
  /** Antigravity next-message suggestion route chosen for this attach, persisted on `session/new`. */
  agySuggestRoute?: AgySuggestMode
  /** Codex next-message suggestion route chosen for this attach, persisted on `session/new`. */
  codexSuggestRoute?: CodexSuggestMode
  /**
   * Standalone hidden-marker prompt instruction for agents that take developer instructions
   * directly (e.g. Codex) when Kettu's own MCP server guide is not attached.
   */
  suggestMarkerPrompt?: string
  /** The session already has a fixed title, so the agent does not need to generate one. */
  titled?: boolean
  /** Native branch leaf id to restore when reopening or reconnecting the session (Pi). */
  branchLeafId?: string | null
  /** Saved DeepSeek Harness agent preset id carried when resuming an existing session. */
  agentPreset?: string
  /**
   * Enforce Kettu's permission gate on every tool call (used for Routines, workflow steps, Bot
   * work sessions, and delegated sub-sessions on harnesses such as Pi that enforce tool
   * permissions through Kettu's extension hook).
   */
  enforcePermissions?: boolean
  /**
   * Every tool goes past `SessionTarget.beforeTool` although no plugin looks at any, for an agent
   * that is told so as it starts: a side chat's.
   */
  watchTools?: true
  /**
   * Authoritative permission tier Kettu enforces inside the adapter's permission gate when
   * `enforcePermissions` is true and opt-in interactive permission modes are off (such as Pi
   * `bot_work`, routines, workflow steps, and delegated sub-sessions). Omitted for scope-gated
   * sessions (`routineScope !== null`), which defer every tool call to `SessionsManager`'s outer
   * scope check.
   */
  enforcedPermissionMode?: WorkflowPermissionMode
  /**
   * Allows fine-grained per-session grants (`mcp_tool`, `write_dir`, `command_prefix`) inside the
   * adapter's permission gate for user-owned enforced sessions without an outer `routineScope`
   * (such as delegated Pi user sub-sessions). Omitted for `routine` and `bot_work` sessions.
   */
  enforcedSessionGrants?: boolean
  /**
   * Active workflow step `options.allowed_paths` allowlist (normalized relative paths). When
   * non-empty, adapters must not short-circuit file-mutating tool calls via native auto-allow
   * modes and must route out-of-scope or unverifiable mutations through `target.requestPermission`.
   */
  stepAllowedPaths?: readonly string[]
  /**
   * Set when attaching after Kettu's own clean idle release (with no local turns, commands, or
   * subagents running) so adapters can distinguish an expected idle recycle from a crash.
   */
  afterCleanIdleRelease?: boolean
  /** The session's project was given another folder since the agent last had it. */
  folderMoved?: boolean
  /** 单会话静态模型服务商直连启动参数（仅在会话显式选用服务商时设置）。 */
  providerLaunch?: SessionProviderLaunchSpec
  /**
   * 仅当用户显式切回官方订阅且需屏蔽终端配置文件中的第三方 `ANTHROPIC_*` 覆盖时为 true；
   * 默认透传会话严禁设置此项。
   */
  officialProviderIsolation?: boolean
  /**
   * Explicit Codex `model_provider` override when launching or resuming without a full Kettu
   * `providerLaunch` (for example, pinning official `'openai'` or preserving an existing thread's
   * original non-Kettu provider across external `config.toml` changes).
   */
  codexModelProvider?: string
  /** Aborts starting or forking a session before it finishes opening, such as a hidden fork. */
  signal?: AbortSignal
  /** Preferred available model to use when a stored session's recorded model was deleted. */
  fallbackModel?: string
  /**
   * Suppresses a harness's own native computer-use feature/plugins (such as Codex's
   * `features.computer_use` and bundled `unified-computer-use@openai-bundled` / `mcp__cua_repl`):
   * set whenever Kettu's Computer use setting is off or Kettu supplies its own policy-guarded
   * `computer_*` MCP tools.
   */
  disableNativeComputerUse?: boolean
  /**
   * Disables Codex's `features.default_mode_request_user_input` for delegated child sessions and
   * automated runs (subagents and routines) so workers cannot emit out-of-band async user-input
   * cards directly to the user instead of reporting back to their parent session.
   */
  disableDefaultModeRequestUserInput?: boolean
  /**
   * When true, allow loading/opening a session whose recorded model was deleted in a detached
   * readable state if the harness cannot reattach live on a fallback model.
   */
  allowDetachedModelFallback?: boolean
}

/** Kettu's memory as a session starts with it. */
export interface SessionMemory {
  /** The memory index and guidance for the session's active layers. */
  text: string
}

/** The hooks a folder's own settings declare, and a digest of them that any change changes. */
export interface FolderHooks {
  hooks: DeclaredHook[]
  digest: string
}

/** Decides whether the hooks a session's folder declares itself may run. */
export interface ProjectHooksGate {
  /**
   * Whether `cwd`'s hooks may not run; while nobody answered for them, the user is asked in the
   * session's thread.
   */
  hold(cwd: string, hooks: FolderHooks): Promise<boolean>
  /** Whether they still may not run in `cwd`, without asking. */
  held(cwd: string, hooks: FolderHooks): Promise<boolean>
}

/**
 * A connection to one running agent. Session ids here are the agent's own; each session's updates
 * reach the target registered for it.
 */
export interface CollectOptions {
  /**
   * Called whenever the agent emits incremental output, reasoning, or non-user item progress
   * during the collected turn so callers can distinguish active generation from a stalled turn.
   */
  onActivity?: () => void
}

/** `missing`: the agent has nothing of the session left, so only Kettu's own copy changes. */
export type UpstreamSync = void | 'missing'

export interface AgentConnection {
  /** Settles once the connection has closed, from either side. */
  readonly closed: Promise<void>
  /**
   * Whether it hands `SessionOptions.memory` to the agent in the session's own instructions;
   * otherwise the host sends that text ahead of the session's first prompt.
   */
  readonly ownInstructions?: boolean
  /**
   * Whether it takes `SessionOptions.systemPromptAppend` for a new session and keeps it out of
   * the session's messages. Only a session created with it has the text; the host records which.
   */
  readonly systemPromptAppend?: boolean
  /** Whether the agent starts a turn of its own to report once its background work ends. */
  readonly reportsBack?: boolean
  /**
   * Explicitly reports whether this live connection supports native `/compact` (false overrides
   * version-based assumptions when a runtime rejects the underlying RPC method).
   */
  readonly supportsCompact?: boolean
  readonly isClosed: boolean
  close(): void

  initialize(appVersion: string, signal?: AbortSignal): Promise<AgentInit>
  authenticate(methodId: string, client?: SignInClient): Promise<void>
  readAuthStatus?(options?: { force?: boolean }): Promise<void>
  /** Drops the models it keeps, so the next session or options read asks the agent again. */
  refreshModels?(): Promise<void>
  logout(): Promise<void>

  /**
   * The permission mode a new session in `cwd` opens with when Settings > Agents sets none, read
   * without opening a session.
   */
  defaultMode?(cwd: string): Promise<string>
  /** Whether this live connection currently supports Full access mode. */
  offersFullAccess?(): boolean
  /**
   * How an open session titles itself, when a specific session differs from the connection-wide
   * `capabilities.ownTitles` (for example, a Claude Code session on a custom gateway whose model
   * cannot run `generate_session_title`). Returns `undefined` when the session is not open.
   */
  ownTitlesFor?(sessionId: string): OwnTitles | null | undefined
  /**
   * Whether the user gave an open session this title in the agent itself, for an agent that stores
   * its own titles and the user's alike; null when that cannot be read now.
   */
  titleRenamed?(sessionId: string, title: string): Promise<boolean | null>

  newSession(cwd: string, options?: SessionOptions): Promise<OpenedSession>
  /** Opens a session again, replaying its history to its target. */
  loadSession(sessionId: string, cwd: string, options?: SessionOptions): Promise<SessionSetup>
  /**
   * 在独立临时子进程中按需单条回放已结束的历史子代理（不挂入父会话进程、不级联加载其下级子代理）；
   * 调用方完成回放并落盘后应立即调用 `closeSession(sessionId)` 回收临时进程。
   */
  loadStandaloneSubagent?(
    sessionId: string,
    cwd: string,
    options?: SessionOptions,
  ): Promise<SessionSetup>
  /**
   * 在父会话的同一底层进程内按需加载指定子代理（供未移除的 Swarm Worker 直连私信复用父进程）。
   * 若该子代理已在父进程就绪则直接幂等返回。
   */
  ensureSubagentLoaded?(childId: string, parentId: string, quiet?: boolean): Promise<void>
  /**
   * Reads cumulative `{ used, size, tokens, cost }` usage for a subagent directly from its
   * persisted session file without loading its full transcript into memory.
   */
  readSubagentUsage?(sessionId: string, cwd: string | null): Promise<SessionUsage | null>
  /** Opens a session again without replaying its history. */
  resumeSession(sessionId: string, cwd: string, options?: SessionOptions): Promise<SessionSetup>
  /**
   * Reads a persisted session's native model provider metadata without loading its runtime config
   * (for example, Codex `thread/read`). Returns null when unavailable.
   */
  readSessionProvider?(
    sessionId: string,
  ): Promise<{ modelProvider: string; model?: string | null } | null>
  /** A new session that starts from this one, up to `point` for an agent with `forkAtMessage`. */
  forkSession(
    sessionId: string,
    cwd: string,
    options?: SessionOptions,
    point?: ForkPoint,
  ): Promise<OpenedSession>
  /** `waitExit`: settles only once a process of the session's own has exited, or rejects. */
  closeSession(sessionId: string, options?: { waitExit?: boolean }): Promise<void>
  deleteSession(sessionId: string): Promise<UpstreamSync>
  /** Marks a session archived upstream when `capabilities.archiveSession` is true. */
  archiveSession?(sessionId: string): Promise<UpstreamSync>
  /** Restores an archived session upstream when `capabilities.archiveSession` is true. */
  unarchiveSession?(sessionId: string): Promise<UpstreamSync>
  /** Syncs a session's display title upstream when `capabilities.renameSession` is true. */
  renameSession?(sessionId: string, title: string): Promise<void>
  listSessions(
    cwd: string | null,
    cursor: string | null,
  ): Promise<{ sessions: ListedSession[]; nextCursor: string | null }>
  /** A copy of a session under a new id, written from the original without opening it. */
  copySession?(sessionId: string, cwd: string): Promise<string>
  /**
   * Whether the session's conversation can be cut, for an agent with `rewind` whose older sessions
   * may not take it. Asked without opening the session.
   */
  canRewind?(sessionId: string, cwd: string): Promise<boolean>
  /**
   * Whether the session can be rewound past its first prompt via native fork (for example, an
   * Antigravity conversation that has invoked subagents cannot be forked, while resetting the
   * first prompt still works). Asked without opening the session.
   */
  canForkRewind?(sessionId: string, cwd: string): Promise<boolean>
  /** `rewindSession` cuts only a session that is open. */
  readonly rewindsOpen?: boolean
  /**
   * Cuts the conversation of a session before the prompt `point` names, for an agent with
   * `rewind`: one that is not open, or with `rewindsOpen` one opened with its options first;
   * `title` is the session's, for a new one the cut makes.
   */
  rewindSession?(
    sessionId: string,
    cwd: string,
    point: RewindPoint,
    title: string | null,
  ): Promise<RewoundSession>
  /**
   * For an agent with `rewindFiles`: stages the cut before the prompt `point` names as the edit
   * goes back, which takes back the files changed since; `rewindSession` then commits it.
   */
  stageRewind?(sessionId: string, cwd: string, point: RewindPoint): Promise<void>
  /** Clears what `stageRewind` staged, which returns the files it took back. */
  unstageRewind?(sessionId: string, cwd: string): Promise<void>
  /** Reads the native branch tree of a session, whether currently live or stored on disk. */
  listBranches?(
    sessionId: string,
    cwd: string,
    preferredLeafId?: string | null,
  ): Promise<SessionBranchesResult>
  /**
   * Switches a session's active native branch to `branchId`. Invokes `beforeReplay` once the
   * native switch succeeds and immediately before replaying the target branch to its target.
   */
  switchBranch?(
    sessionId: string,
    cwd: string,
    branchId: string,
    options?: SessionOptions,
    beforeReplay?: () => void,
  ): Promise<{ setup: SessionSetup; branches: SessionBranchesResult }>

  /** Routes a session's updates to `target`, first replaying any that arrived early. */
  register(sessionId: string, target: SessionTarget): void
  /**
   * Stops routing a session's updates; with `target`, only while it is the one registered.
   * 当 `options.unload` 为 true 时仅从活跃内存卸载路由（不加入永久忽略表），以便子 Agent 再次唤醒时恢复。
   */
  unregister(sessionId: string, target?: SessionTarget, options?: { unload?: boolean }): void
  /** Updates for a session Kettu closed wait for its next register again, like early ones. */
  reopen(sessionId: string): void
  /** True when the user explicitly disabled or denied Kettu's MCP server in the agent's own config. */
  readonly kettuMcpDisabled?: boolean
  /** Re-reads the agent's own config to verify whether Kettu's MCP server is disabled by the user. */
  refreshKettuMcpDisabled?(): Promise<boolean>
  /** The session `id` runs under: its own if Kettu has it, else the one the agent named. */
  rootOf(id: string): string

  /** `sent` hears the agent's own id for the prompt, for an agent with `rewind`. */
  prompt(
    sessionId: string,
    prompt: readonly PromptBlock[],
    sent?: (ref: string) => void,
    options?: PromptOptions,
  ): Promise<PromptResult>
  /**
   * Prompts a session no thread shows, such as one made for a report or side question, with text
   * or prompt blocks, and returns the text of each agent message of the turn, in order. Its other
   * updates are dropped.
   */
  collect(
    sessionId: string,
    prompt: string | readonly PromptBlock[],
    options?: CollectOptions,
  ): Promise<string[]>
  /**
   * Like `collect`, while also returning token usage, model, and timing metrics when the adapter
   * observes them during the turn.
   */
  collectWithUsage?(
    sessionId: string,
    prompt: string | readonly PromptBlock[],
    options?: CollectOptions,
  ): Promise<CollectedTurn>
  /**
   * Sends a message into the running turn. An agent with no turn running answers
   * `promptRequired` instead of starting one, and the message stays Kettu's.
   */
  steer(
    sessionId: string,
    prompt: readonly PromptBlock[],
    options?: PromptOptions,
  ): Promise<'injected' | 'promptRequired'>
  /**
   * Escalates an unread non-interrupting quick-reply steer (`messageRef`) to an immediate
   * interrupting steer if the main turn has not yet started reading it.
   */
  promoteSteer?(
    sessionId: string,
    messageRef: string,
  ): Promise<{ interrupted: boolean; ref?: string }>
  cancel(sessionId: string): Promise<void>
  /** Stops one of the session's background tasks. Absent where the agent reports none. */
  stopTask?(sessionId: string, taskId: string): Promise<void>
  /** 为无独立 OS 进程的后台任务（如定时任务）构造请求智能体取消该任务的指令文本。 */
  cancelTaskPrompt?(sessionId: string, taskId: string): string | null
  /** The end of a background task's output, at most 8 KiB. */
  taskOutput?(sessionId: string, taskId: string): Promise<{ output: string; truncated: boolean }>
  /** 按字节偏移分段读取后台任务完整运行日志（用于居中日志弹窗的分页加载与 Live Tail）。 */
  taskLog?(
    sessionId: string,
    taskId: string,
    options?: { maxBytes?: number; beforeOffset?: number },
  ): Promise<import('@shared/agent-host').TaskLogResult>
  /**
   * Answers a side question from the session's own conversation, beside its turn and without
   * adding to it. Absent where the agent has no side question of its own; rejects with
   * `SideQuestionUnsupported` where this version lacks it.
   */
  sideQuestion?(
    sessionId: string,
    ask: SideQuestion,
    events: SideAnswerEvents,
    signal: AbortSignal,
  ): Promise<SideAnswer>
  /**
   * Adds earlier messages to the history the session's model sees, ahead of its next turn. False
   * where this agent's version takes none, and the host sends them with the prompt instead.
   */
  injectHistory?(sessionId: string, messages: readonly HistoryMessage[]): Promise<boolean>
  setMode(sessionId: string, modeId: string): Promise<void>
  setConfigOption(
    sessionId: string,
    optionId: string,
    value: string | boolean,
  ): Promise<ConfigOption[]>
  /**
   * Returns true when an Antigravity (`agy acp`) session subprocess has been observed with an
   * empty model table or model lookup failure and should be evicted before the next retry.
   */
  isAgySessionPoisoned?(sessionId: string): boolean
  /** Pauses or resumes agent-side post-turn prompt suggestions when the session is out of view. */
  setPromptSuggestionsPaused?(sessionId: string, paused: boolean): Promise<void>
  /**
   * Samples a one-shot next-message suggestion on `sessionId` (such as Codex `thread/sample`)
   * without forking the thread or mutating its prompt prefix. Returns `null` when unsupported,
   * aborted, or when the thread has no matching completed turn.
   */
  sampleNextMessage?(
    sessionId: string,
    prompt: string,
    signal: AbortSignal,
    expectedTurnId?: string | null,
  ): Promise<SampleNextMessageResult | null>

  /**
   * Whether it can open sessions for Kettu's own use and remove them without a trace in the
   * agent's history. Known once `initialize` has answered.
   */
  readonly hiddenSessions: boolean
  /**
   * Whether it can open sessions for Kettu's own use that are only read and never prompted, such
   * as for the agent menu's options, and remove those without a trace. True wherever
   * `hiddenSessions` is.
   */
  readonly unpromptedSessions: boolean
  /**
   * Whether the tools Kettu's server lists in `autoAllow` run without asking the user, as the
   * agent is told at start. False or missing where the agent asks for them as for any tool.
   */
  readonly allowsKettuTools?: boolean
  /** Removes such a session and drops its late updates; failures go to `log` while it is open. */
  removeHidden(sessionId: string, log: (message: string) => void): Promise<void>

  /**
   * Answers one question in a hidden session of its own in `dir`, with no tools, MCP servers,
   * hooks or settings and no history kept, its text streamed to `onText` as it comes; resolves
   * with the whole answer, and `signal` cancels it. Absent where the agent cannot run one so.
   */
  answerQuestion?(
    dir: string,
    prompt: readonly PromptBlock[],
    onText: (text: string) => void,
    signal: AbortSignal,
    options?: SideQuestionOverrides,
  ): Promise<string>
  /** Same as `answerQuestion`, also returning the concrete model that produced the answer. */
  answerQuestionWithUsage?(
    dir: string,
    prompt: readonly PromptBlock[],
    onText: (text: string) => void,
    signal: AbortSignal,
    options?: SideQuestionOverrides,
  ): Promise<{ text: string; model: string | null }>

  /**
   * The current use of the agent's plan limits, answered by the agent itself. Without it the host
   * runs the agent's report command in a hidden session.
   */
  readLimits?(options?: { fresh?: boolean }): Promise<PlanLimit[]>
  /**
   * Reads refreshed account plan limits in-process over an already-running session connection
   * (e.g. `agy acp` 1.5.31+ `/usage`) without spawning a second CLI subprocess.
   * Returns `[]` when `/usage` succeeds without a quota section, or `null` when unavailable,
   * transiently unreadable, or unsupported.
   */
  readLiveLimits?(existingLimits?: readonly PlanLimit[]): Promise<PlanLimit[] | null>
  /** A request of the agent's own protocol outside any session, for what only its harness has. */
  request?<T>(method: string, params?: unknown): Promise<T>
  /**
   * What fills a session's context, answered by the agent itself. Without it the host runs the
   * agent's report command in a hidden fork of the session.
   */
  readContext?(
    sessionId: string,
    cwd: string,
    options: SessionOptions,
  ): Promise<ContextBreakdown | null>
  readContextEstimates?(sessionId: string, cwd: string): Promise<ContextEstimates>
  /**
   * Reads persisted assistant reply parts for the session's latest turn from the agent itself,
   * used to reconcile a turn whose thread ended with `agent_stopped` before its reply reached Kettu.
   */
  readLatestTurnReplies?(sessionId: string): Promise<LatestTurnReply[] | null>
  /**
   * Actively probes whether a shared agent process still answers lightweight local control-plane
   * requests. Returns `true` when alive (or already closed) and `false` when the probe timed out.
   */
  probeLiveness?(timeoutMs?: number): Promise<boolean>
}
