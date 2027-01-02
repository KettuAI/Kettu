// What the session manager is given: its timings and the parts of the host it calls.

import type { PlanLimitNoticeLevel } from '@shared/plan-limits'
import type { AttentionParts } from '@shared/attention-parts'
import type { NotificationSoundScenario } from '@shared/notification-sounds'
import type { RemoteSessionPermission } from '@shared/host-dispatch'
import type { SessionImportDiscoveryService } from '../session-import/discovery-service'
import type { SessionSummary } from '@shared/agent-host'
import type { FileAccessStatus } from '@shared/file-access'
import { CONTEXT_REFRESH_MS } from '@shared/context'
import type { ComputerApp, ComputerSetupStep } from '@shared/computer-use'
import type { AttentionRequest, BusyCounts } from '@shared/host-control'
import type { Platform } from '@shared/platform'
import type { PluginControls } from '@shared/plugin-controls'
import type { PluginHookEvent } from '@shared/plugins'
import type { PluginMentionRef } from '@shared/plugin-refs'
import type { PluginAsker } from '@shared/plugin-views'
import type { PortDevice } from '@shared/remote/device'
import type {
  BotGrantLevel,
  BotMentionTarget,
  BotSessionRef,
  BotWorkPermissionAnswer,
  BotWorkVisibility,
} from '@shared/bots'
import type { BotWorkRequestState } from '../bots/work-session-requests'
import type { PermissionScope } from '@shared/routines'
import type { HostSettings } from '@shared/settings'
import type {
  MemoryAction,
  MemoryDraft,
  MemoryEntry,
  MemoryLayer,
  MemoryScope,
  MemorySource,
} from '@shared/memory'
import type { MemoryToolAccess } from '../memory/index-text'
import { DECISION_UNDO_GRACE_MS } from '@shared/decision'
import type {
  AgentId,
  FromDevice,
  FromSession,
  PatchBatch,
  ThreadEntry,
  TokenTotals,
  ToolEntry,
} from '@shared/thread'
import type { ProtocolBridgeSupervisor } from '../bridge'
import type { AgentProviderManager } from '../providers/manager'
import type { AgentInboxFinished, AgentInboxItem, AgentInboxKind } from '@shared/agent-inbox'
import type { CreateAgentInboxItemInput, ResolveAgentInboxOptions } from '../inbox/store'
import type { AgentOptionsStore } from '../agent-options'
import type { Attachments } from '../attachments'
import type { AgentManager } from '../agents'
import type { AgentConnection, McpServer, SessionOptions } from '../connection'
import type { Diagnostics } from '../diagnostics'
import type { McpProblem } from '../host/mcp-problems'
import type { McpTransports } from '../marketplace/servers'
import type { SessionSkill } from '../marketplace/skill-tools'
import type { CommandNeeds } from '../commands/format'
import type { CommandExpansion } from '../commands/service'
import type { FoundRole } from '../roles/service'
import type { applyTurnUndo } from '../turn-undo'
import type { GitServiceApi } from '../git/api'
import type { Exec } from '../git/exec'
import type { SessionWatch } from '../plugin-runtime/session-watch'
import type { ProjectHooksAnswers } from '../project-hooks'
import type { ProjectMcpAnswers } from '../project-mcp'
import type { FolderDeclared, FolderServer } from '../project-settings'
import type { PreparedRecords, WatchTarget } from '../prepared'
import type { Projects } from '../projects'
import type { OutsideReader } from '../outside-sessions'
import type { CacheTtlReader } from '../prompt-cache'
import type { PromptPrefixStore } from '../prompt-prefix-store'
import type { ModelRequestsReader } from '../model-requests/reader'
import type { SubagentRecordReader } from '../claude/subagent-record'
import type { IdleRelease } from '../idle-release'
import type { RoutineSessionHooksRef } from '../routines/hooks'
import type { SessionStart } from '../turn-origin'
import type { SendsFile } from '../sends'
import type { DrawingsNet } from './drawings'
import type { TurnSender as LiveTurnSender } from './live'
import type { TurnSender } from './outside-turns'
import type { TaskSessionHooksRef } from '../workflow/engine'
import type { StepPathsGit } from '../workflow/step-paths'
import type {
  PluginApproval,
  PluginAttachment,
  PluginDenial,
  PluginMessage,
  PluginRewrite,
  PluginRoute,
  PluginVerdict,
  RequestFacts,
  RouteOffer,
} from '../plugin-runtime/hooks'
import type { ScratchFolders } from '../scratch'
import type { WorktreeManager } from '../worktrees/manager'
import type { JsonFile, ReturnedFile, SessionRecord, SessionsFile } from '../storage'
import type { RunningSessionsFile } from './running-file'
import type { SessionToolSets } from './session-tool-sets'
import type { ServiceSuggestMode, SessionToolStatus } from '../artifacts/service'
import type { MapperEffect } from '../session-updates'
import type { TurnUsage } from '@shared/turn-usage'
import type { ThreadStore } from '../threads/store'
import type {
  AntigravitySessionUsageSnapshot,
  AntigravitySessionUsageTarget,
  AntigravitySubagentUsageTarget,
} from '../usage/antigravity-subagents'
import type { GivenTools } from './tool-reminders'
import type { UsageRow } from '../usage/model'

export interface SessionTimings {
  /** 结构、状态、权限等常规补丁的最大推送间隔（毫秒）。 */
  flushMs: number
  /** 纯流式文本/输出增量补丁（`entry.appendText` / `entry.appendOutput`）的合批间隔（毫秒），与前端 32ms 步进对齐。 */
  streamFlushMs: number
  /** How long the host waits for an agent to confirm `session/cancel` before ending the turn. */
  cancelFallbackMs: number
  /** How long a steer still unanswered when its turn ends may hold up the next delivery. */
  steerSettleMs: number
  /** How long `letGo()` waits for `connection.closeSession()` before detaching locally. */
  closeSessionTimeoutMs: number
  /** How long a restart, or the next attach after one, waits for the agent's old process to exit. */
  restartExitMs: number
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
  /**
   * Bot 主会话（含其下各对话）收到工作汇报/系统唤醒后，在完全零流式输出、零工具活动且无交互等待时
   * 判定为静默卡死的保守超时时长（毫秒）。
   */
  botReportSilentStallMs: number
  /**
   * Silence duration (ms) with no stream output, tool activity, or blocking waits before a
   * running turn surfaces `modelWait` ("Waiting for model response"); 0 disables the silence timer.
   */
  modelWaitMs: number
  /** Undo grace window before a decision answer is dispatched to the session. */
  decisionUndoGraceMs: number
  /** Bounded backoff delays (ms) for retrying a native Antigravity turn after evicting a poisoned process. */
  agyPoisonRetryBackoffMs: readonly number[]
  /** Single cancellable backoff delay (ms) before retrying an output-free concurrency-limited turn on the same account. */
  concurrencyRetryBackoffMs: number
  /** How long a draft command probe waits after register() for async harness command updates. */
  commandProbeWaitMs: number
  /** How long cached draft command probe results stay fresh before re-probing. */
  commandProbeTtlMs: number
  /** How long an unused Bot blank-chat prepared session stays warm on the host before expiring. */
  botPreparedIdleMs: number
}

export const SESSION_TIMINGS: SessionTimings = {
  flushMs: 16,
  streamFlushMs: 32,
  cancelFallbackMs: 10_000,
  steerSettleMs: 5_000,
  closeSessionTimeoutMs: 5_000,
  restartExitMs: 20_000,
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
  botReportSilentStallMs: 300_000,
  modelWaitMs: 30_000,
  decisionUndoGraceMs: DECISION_UNDO_GRACE_MS,
  agyPoisonRetryBackoffMs: [2_000, 5_000],
  concurrencyRetryBackoffMs: 3_000,
  commandProbeWaitMs: 2_000,
  commandProbeTtlMs: 5 * 60_000,
  botPreparedIdleMs: 30 * 60_000,
}

export interface SessionEvents {
  /**
   * Broadcasts coalesced patch batches to watching ports. `legacy` downgrades `entry.appendOutput`
   * for peers without `tool-output-append`; `withImageRefs` extracts large inline images into
   * stored blob refs for local windows and peers advertising `patch-image-refs`.
   */
  patches(
    batch: PatchBatch,
    portIds: readonly string[],
    legacy?: () => PatchBatch,
    withImageRefs?: (source: PatchBatch) => PatchBatch,
  ): void
  /** To every port, or to `portIds` alone for a prepared session. */
  summary(summary: SessionSummary, portIds?: readonly string[], rev?: number): void
  /** To every port. `prepared`: it was one window's alone and never listed. */
  removed(sessionId: string, rev?: number, prepared?: boolean): void
  /** Sessions archived or deleted: what belongs to them outside this host, their terminals, ends. */
  ended(sessionIds: string[]): void
  /**
   * A message waits in the host for a window to take back; null for New session. To every port,
   * or to `portIds` alone, the one that sent it.
   */
  returned(sessionId: string | null, portIds?: readonly string[]): void
  /** A failed turn was retried; tells online clients to clear an untouched returned draft. */
  returnedCleared?(sessionId: string, match?: { text?: string; attachmentIds?: string[] }): void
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
    meta?: {
      changedFiles?: number
      backgroundTasks?: number
      soundScenario?: NotificationSoundScenario
      /** What the title and body are made of, for a device that writes them itself. */
      parts?: AttentionParts
      /** Inbox summary item opened when clicking an auto-archive completion notification. */
      inboxItemId?: string
    },
  ): void
  /** Away-only plan-limit notification scoped to one session (takeover, wait, stop, or resume). */
  planLimitNotice?(notice: {
    sessionId: string
    agentId: AgentId
    level: PlanLimitNoticeLevel
    key: string
    title: string
    body: string
  }): void
  /** A native subagent finished a running turn (sound-only cue; emits no OS banner). */
  subagentEnded?(sessionId: string): void
  badge(count: number): void
  /** What waits for the user now, by session, each change of it. */
  waiting(sessions: Record<string, string[]>): void
  /** The session was shown or marked read, so its turn was seen. */
  seen(sessionId: string): void
  /** The user looked at the session; unlike `seen`, a turn that starts does not count. */
  viewed?(sessionId: string): void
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
    bridge?: boolean,
    version?: string | null,
  ): McpServer[]
  /** Whether the local stdio MCP bridge helper binary is available on this host. */
  hasBridge?(): boolean
  /**
   * Resolves the session's upfront direct MCP tool names (e.g. for Pi deferred-exposure sync
   * with `#4435` empty-memory deferring). Optional for tests and non-deferred hosts.
   */
  directTools?(sessionId: string, record: SessionRecord): Promise<string[] | undefined>
  /**
   * The Marketplace's servers an attach of the agent's session passes beside those, over the
   * transports it speaks, renamed where `taken` already has a name. They are recorded as what the
   * session's agent has, unless they are for a query `aside`, beside that agent.
   */
  library(
    sessionId: string,
    record: SessionRecord,
    connection: AgentConnection,
    transports: McpTransports,
    taken: readonly string[],
    /** The servers of the session's folder the user let start, which Kettu runs as well. */
    project: readonly FolderServer[],
    aside: boolean,
    version?: string | null,
  ): McpServer[] | Promise<McpServer[]>
  /**
   * What the library hands the record's agent now, each server by name with a digest of how it
   * runs, to tell what changed since a session attached.
   */
  libraryPrint?(record: SessionRecord): Record<string, string>
  /** A digest of every extension the record's agent is handed as it starts: servers and skills. */
  extensionPrint?(record: SessionRecord): string
  /**
   * The names of the tools each library server gives the session, by server; null for one whose
   * tools are not known. A server that left the library keeps the tools it last had here.
   */
  toolNames?(sessionId: string): ReadonlyMap<string, readonly string[] | null>
  /** The library servers, or tools of theirs, that the session's agent does not have, and why. */
  problems?(sessionId: string): McpProblem[]
  /** The session left memory, closed, released or deleted: its token ends. */
  detached(sessionId: string): void
  /**
   * Whether the session's current Kettu HTTP MCP grant has received at least one authenticated
   * request from its agent; `null` when the session has no active own-server grant.
   */
  hasConnected?(sessionId: string): boolean | null
  sessionToolStatus?(sessionId: string): SessionToolStatus | null
  /** Kettu's tools as the session's agent has them now; null for one that was given none. */
  given?(sessionId: string): GivenTools | null
  toolsChanged?(sessionId: string): void
  turnEnded(sessionId: string): void
  /**
   * The paragraph on where Kettu's tools are and when to use them, for an agent that takes it
   * ahead of its prompt rather than in instructions of its own; `suggests` selects tool, marker,
   * or disabled next-message suggestions, and `plan` controls whether `PLAN_PROMPT` is included.
   */
  guide(
    agentId: AgentId,
    suggests: ServiceSuggestMode,
    plan?: boolean,
    record?: SessionRecord,
    sessionId?: string,
    version?: string | null,
  ): string
  /** Whether every built-in tool is off for the session, so nothing may point the agent to one. */
  builtinsOff?(sessionId: string): boolean
  /** 判断内置 MCP 的 `memory` 能力组是否已整体禁用（禁用时同步跳过 `<kettu-memory>` 注入）。 */
  memoryDisabled?(): boolean
  /** 返回指定会话当前有效启用的记忆 MCP 工具集合；全部关闭时返回 null。 */
  memoryTools?(sessionId: string): MemoryToolAccess | null
}

/** What decides the skills and servers of a session; one still being made has no folder here. */
export type CommandSession = Pick<SessionRecord, 'bot' | 'startedBy' | 'parentId'> &
  Partial<Pick<SessionRecord, 'projectPath' | 'projectOwner'>>

/** Kettu's own slash commands, as sessions use them. */
export interface SessionCommands {
  /**
   * The message a text starting with one of the commands expands to; null when it starts with
   * none, or with a name the agent has itself. Throws when the command cannot go.
   */
  expand(text: string, agentOwn: ReadonlySet<string>): Promise<CommandExpansion | null>
  /** What of `needs` the session `of` is not handed anyway, which it must be given. */
  extra(agentId: AgentId, needs: CommandNeeds, of?: CommandSession | null): CommandNeeds
}

/** Kettu's own events as plugins hear of them, and the hooks that may act. */
export interface SessionPlugins {
  /** A plugin's title, as the thread names it; its id when it is gone. */
  title(pluginId: string): string
  /** What the user decided about a plugin on its page. */
  controls(pluginId: string): Readonly<PluginControls>
  /** Whether a plugin would be sent the event, so nothing is worked out when none would. */
  wants(event: PluginHookEvent): boolean
  /** Tells the plugins that hold the event's permission; nothing waits for them. */
  emit(
    event: PluginHookEvent,
    session: SessionSummary,
    payload?: Record<string, unknown>,
    content?: Record<string, unknown>,
    extra?: Readonly<Record<string, Record<string, unknown>>>,
  ): void
  /** What is told as any session plugins may know of changes; absent where nothing listens. */
  readonly watch?: Pick<
    SessionWatch,
    'wants' | 'wantsChanges' | 'created' | 'changed' | 'output' | 'removed'
  >
  /** What plugins make of a message before it goes: changed, held or left as it is. */
  rewrite(session: SessionSummary, message: PluginMessage): Promise<PluginRewrite>
  /**
   * What plugins attach to a message about to be sent, within a deadline Kettu never exceeds;
   * `asked` had their say while the message could still be changed.
   */
  attachments(
    session: SessionSummary,
    text: string,
    asked?: ReadonlySet<string>,
  ): Promise<PluginAttachment[]>
  /** What the items the user mentioned add to the message, or why one could not be added. */
  mentions(
    session: SessionSummary,
    mentioned: readonly (PluginMentionRef & PluginAsker)[],
  ): Promise<PluginAttachment[]>
  /**
   * The plugin that denies a permission request within the deadline or, for one it `may`, that
   * approves it by the rules the user turned on for it.
   */
  check(
    session: SessionSummary,
    facts: RequestFacts,
    may: { approve: boolean },
  ): Promise<PluginVerdict | null>
  /** An approval was given in place of the user's answer. */
  approved(approval: PluginApproval, facts: RequestFacts): void
  /** The plugin that stops a tool before it runs, or wants the user asked about it. */
  beforeTool(
    session: SessionSummary,
    facts: RequestFacts,
  ): Promise<{ stop: PluginDenial } | { ask: PluginDenial } | null>
  /** The account a plugin chose for a turn, among the ones it was offered. */
  route(session: SessionSummary | null, offer: RouteOffer): Promise<PluginRoute | null>
}

/** Kettu's own roles, as sessions start as them. */
export interface SessionRoles {
  /**
   * The role a reference names. Throws when none does, or when a skill or MCP server it names is
   * not installed or is turned off.
   */
  resolve(ref: string): Promise<FoundRole>
  /** Optional lookup without throwing, used to preserve role dependencies across agent switches. */
  find?(ref: string): Promise<FoundRole | null>
}

/** Kettu's memory as sessions hand it to their agents and write what their agents propose. */
export interface SessionMemoryDeps {
  readonly enabled: boolean
  /** Whether Bot memory (`layer: "bot"`) is enabled independently of `enabled` (defaults to `enabled`). */
  readonly botEnabled?: boolean
  /**
   * @param botMemory Whether the session receives Bot memory in a separate context block.
   * @param botSession Whether to use owner-scoped guidance, even with Bot memory off.
   * Defaults to `botMemory`.
   */
  index(
    project: string | null,
    tools: boolean | MemoryToolAccess,
    botMemory?: boolean,
    botSession?: boolean,
  ): Promise<string>
  /** The Bot's own memory index, which its work sessions get ahead of the project's and global. */
  botIndex?(botId: string, tools?: boolean | MemoryToolAccess): Promise<string>
  /** Tool guidance block for Bot sessions when global/project memory is off and Bot memory is on. */
  botOnlyIndex?(tools: boolean | MemoryToolAccess): string
  save(
    scope: MemoryScope,
    id: string | null,
    draft: MemoryDraft,
    by: MemorySource,
  ): Promise<{ entry: MemoryEntry; undo: string | null }>
  remove(
    scope: MemoryScope,
    id: string,
    by: MemorySource,
  ): Promise<{ undo: string | null; title: string }>
  undo(undoId: string): Promise<'undone' | 'changed' | 'gone'>
}

/** A memory write an agent made directly, as its thread records it. */
export interface MemoryWritten {
  layer: MemoryLayer
  action: MemoryAction
  memoryId: string
  title: string
  undo: string | null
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
  /** Owning BotRequest id recorded on the work session, for startup-safe lookup before `sessionId` binding. */
  botRequestId?: string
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
  /** Resolved concrete MCP tool `(server, tool)` when Kettu could identify one unambiguously. */
  mcpTool?: { server: string; tool: string }
}

export interface SessionManagerDeps {
  /** The skills and servers Bots and remote workflow steps carry of their own. */
  botTools?: Pick<SessionToolSets, 'arrived' | 'arrivedFromCreate' | 'leavesOwnOut'>
  platform: Platform
  /** Why no run may start now, as while a project's folder is changed; null when they may. */
  runsHeld?(): string | null
  /** Running Kettu version, recorded on resume events so the thread shows what resumed it. */
  appVersion?: string
  /** Server-authoritative identity of this host, used for sub-session permission scope checks. */
  hostId?: string
  /** Kettu application data directory, blocked from Bot extra-folder and subdirectory sessions. */
  userDataPath?: string
  agents: AgentManager
  /** What the Bots and the workflow tasks know of where a session was started. */
  sessionStart?: (sessionId: string) => SessionStart
  projects: Projects
  scratch: ScratchFolders
  /** Makes and prepares sessions' worktrees; without it no session gets one. */
  worktrees?: WorktreeManager
  /** Compares the files of a paired computer's step with its `allowedPaths`; without it none are. */
  stepGit?: StepPathsGit
  file: JsonFile<SessionsFile>
  /** External content-addressed store for frozen prompt prefixes; defaults next to `sessions.json`. */
  promptPrefixes?: PromptPrefixStore
  /** Live snapshot of actively running user sessions for restart/crash interruption detection. */
  runningSessions?: JsonFile<RunningSessionsFile>
  /** Messages no session took, kept until a window takes them back. */
  returned: JsonFile<ReturnedFile>
  /** The messages sent with an id, by which one sent again runs once; in memory without it. */
  sends?: JsonFile<SendsFile>
  /** Hands a streamed artifact write's arguments to the artifacts' viewers. */
  artifactWrite?: (
    sessionId: string,
    write: Extract<MapperEffect, { kind: 'artifactWrite' }>,
  ) => void
  /** Synchronizes artifact comment batches with the exact session turns and queue entries they bind to. */
  commentBatches?: {
    turnStarted(sessionId: string, batchId: string): void
    turnEnded(sessionId: string, batchIds: readonly string[]): void
    dropped(sessionId: string, batchId: string): void
    queueChanged(sessionId: string): void
  }
  /** The user's answers about each folder's own MCP servers; without them none start. */
  projectMcp?: ProjectMcpAnswers
  /**
   * The user's answers about each folder's own settings, Claude Code's hooks among them; without
   * them none apply.
   */
  projectHooks?: ProjectHooksAnswers
  /** Reads what a folder declares for an agent; without it Kettu runs none of its servers. */
  folderDeclared?(cwd: string, agentId: AgentId): Promise<FolderDeclared>
  /** Adds `cwd` to Gemini CLI's `trustedFolders.json` and returns the resolved rule path. */
  trustGeminiFolder?(agentId: AgentId, cwd: string): Promise<string>
  /** Notifies ports when a folder's project config authorization (allow/skip/reset) changes. */
  onProjectConfigConsentsChanged?(change?: {
    folder?: string
    action?: 'allow' | 'reset' | 'answer'
  }): void
  /** Whether a port is still open, so a failed start knows whether its window can take its message. */
  portOpen(portId: string): boolean
  /** Whether Kettu's Computer use is currently enabled in host settings. */
  computerUseEnabled?(): boolean
  /** The paired device an open port serves, null for a window's; without it every port is one. */
  portDevice?(portId: string): PortDevice | null
  /** The paired desktop app whose browser a session uses now; null when it uses none. */
  browserInUse?(sessionId: string): LiveTurnSender | null
  /** The host has a browser of its own, which work the user sets off keeps using. */
  hasOwnBrowser?: boolean
  /** Whether at least one full local desktop window port is connected to this host. */
  hasLocalPort?(): boolean
  /** Where threads are stored; without it every session opens through its agent. */
  threads: ThreadStore | null
  /** Dual-channel read-only Session Import 2.0 discovery & preview service. */
  importDiscovery?: SessionImportDiscoveryService
  /** Active Kettu account id for filtering account-owned artifacts out of session outputs. */
  artifactAccount?(): string | null
  /** 当会话存储历史被删除、截断或重写时通知外部缓存（例如媒体路径授权正缓存）失效。 */
  onThreadHistoryChanged?(sessionId: string): void
  /** Called for live (non-replayed) user or tool thread entries so usage trackers can observe them. */
  onThreadEntry?(sessionId: string, agentId: AgentId, entry: ThreadEntry): void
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
  /** Agent-scoped model provider manager (direct upstream or local protocol conversion). */
  agentProviders?: AgentProviderManager
  /** A turn on this model provider ended. Must return at once. */
  providerUsed?: (providerId: string) => void
  /** On-demand local protocol conversion sidecar supervisor. */
  protocolBridge?: ProtocolBridgeSupervisor
  /** Each agent's options for New session, kept from its new sessions and the user's choices. */
  options?: AgentOptionsStore
  /** Where each turn's usage is recorded; without it nothing is. */
  usage?: {
    record(rows: UsageRow[]): void
    /** Reads what is new in these agents' logs, when Usage on this computer is on. */
    syncAgents(agentIds: AgentId[]): Promise<void>
    /** 读取传统线程缺失的每回合用量明细；传入 `turnEntryIds` 时可按主键精准点查。 */
    sessionTurnUsage?(
      sessionId: string,
      turnEntryIds?: readonly string[],
    ): Promise<Record<string, TurnUsage>>
    /** 采集 Antigravity 子代理（含嵌套后代）的落盘用量并幂等写入 `source = 'kettu'`。 */
    recordAntigravitySubagents?(
      target: AntigravitySubagentUsageTarget,
    ): Promise<Record<string, TokenTotals>>
    /** Reads aggregated Antigravity subagent usage stored under `ob-sub:` keys, for cost estimates. */
    subagentTurnUsage?(agentId: AgentId, acpSessionId: string): Promise<TurnUsage | null>
    /** Reads cumulative Antigravity tokens and estimated cost from disk without writing to the DB. */
    readAntigravitySessionSnapshot?(
      target: AntigravitySessionUsageTarget,
    ): Promise<AntigravitySessionUsageSnapshot | null>
  }
  /** Reads how long a session's prompt cache lasts from the agent's own transcript. */
  cacheTtl?: CacheTtlReader
  /** Reads a subagent's effort and speed from the agent's own record of it. */
  subagentRecord?: SubagentRecordReader
  /** Reads a session's requests to its model from the agent's own record of the session. */
  modelRequests?: ModelRequestsReader
  /**
   * Reads how a Claude Code session last ran outside Kettu and whether a process there still has
   * it open; without it a session is imported and attached unchecked.
   */
  outside?: OutsideReader
  /** Resolves once the host has started; null when it has. */
  starting?(): Promise<void> | null
  /** 删除墓碑保留上限（默认 `SESSION_LIST_TOMBSTONE_LIMIT`），便于测试覆盖窗口溢出回退。 */
  listTombstoneLimit?: number
  /** When idle Claude Code sessions let their agent go; without it they follow `timings`. */
  idleRelease?: IdleRelease
  /** The attachments drafts and queued prompts hold; without it a prompt carries none. */
  attachments?: Attachments
  /** macOS file access probing, protected attachment copy, and session copy cleanup. */
  fileAccess?: {
    isDesktopApp: boolean
    homeDir: string
    probeFullDiskAccess: () => Promise<FileAccessStatus>
    copyProtectedPath: (sourcePath: string, sentDir: string) => Promise<string | null>
    removeSessionCopies: (sessionId: string) => Promise<void>
    stopped?: (sessionId: string) => void
  }
  /** Reads and downloads the pictures tools make; without it a web address brings none. */
  drawings?: { homeDir: string; net: DrawingsNet }
  /** The artifacts service; without it every attach passes no MCP servers. */
  mcp?: SessionMcp
  /**
   * The skills an attach of the session passes, Kettu's own with them when `kettu`, the session
   * reaching Kettu's server, and a workflow step's own; without it none.
   */
  skills?: (
    record: SessionRecord,
    kettu: boolean,
  ) => Promise<Pick<SessionOptions, 'skillRoots' | 'localPlugins' | 'skillsOff'>>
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
  /** The level one of a Bot's chats runs at, which a new agent taking it over starts at too. */
  botChatLevel?(botId: string, sessionId: string): BotGrantLevel | null
  /** 返回 Bot 对话的入口权限上限，用于群聊对话原生模式切换的安全校验。 */
  botChatCeiling?(botId: string, sessionId: string): BotGrantLevel
  /**
   * How far what comes from outside may go in a Bot's local session now, against what it was sent
   * with: by the sender's role, the entry and the grants of its work. Null when nothing says so.
   */
  botTurnCeiling?(sessionId: string, sender: TurnSender | null): BotGrantLevel | null
  /** The name the chat strip gives one of a Bot's chats; null for a work session. */
  botChatName?(
    botId: string,
    sessionId: string,
  ): { main: true } | { main: false; title: string } | null
  /** 判断 `bot_main` 会话归属的对话当前是否允许自动生成/同步标题（未归档、非外部渠道、未手动改名且未被任务占用）。 */
  botChatAutoTitleEligible?(sessionId: string, botId?: string): boolean
  /** 当 `bot_main` 会话自动生成或同步到新标题时通知 `BotManager` 回写 `chat.title`。 */
  onBotChatTitleChanged?(sessionId: string, title: string, source: 'auto' | 'regenerate'): void
  /** Folders a Bot session may read outside its own: the Bot's local grants and one-time grants. */
  botReadRoots?(botId: string, sessionId: string): string[]
  /** Extra local folders explicitly granted write/commands/full access to a Bot. */
  botWriteRoots?(botId: string, sessionId: string): string[]
  /** Whether this Bot currently holds a persistent MCP tool grant for `(server, tool)`. */
  botHasMcpToolGrant?(botId: string, server: string, tool: string): boolean
  /** Persists a concrete MCP tool grant on this Bot after explicit user approval. */
  grantBotMcpTool?(botId: string, server: string, tool: string): Promise<boolean | void>
  /** Brings an archived chat back as one of its Bot's chats; false when no Bot keeps it. */
  restoreBotChat?(sessionId: string): Promise<boolean>
  /** Notifies BotManager after a `bot_main` session is archived so `bot.chats` and sidebar state stay in sync. */
  onBotChatArchived?(sessionId: string): Promise<boolean | void>
  /** Returns the hidden `<kettu-bot-context>` system block for one of a Bot's chats. */
  botMainContext?(
    botId: string,
    sessionId: string,
    options?: { chatId?: string },
  ): Promise<string | null>
  /** The hidden block for a Bot's worktree work session: how its change is checked and delivered. */
  botWorkContext?(botId: string, sessionId: string): Promise<string | null>
  /** Explicit `ROLE.md` work/coding rules for a non-worktree Bot work session, if any. */
  botWorkRulesContext?(botId: string, sessionId: string): Promise<string | null>
  /** 按候选 handle 解析普通会话当前可见的真实 Bot，用于注入隐藏的句中提及交接引导。 */
  botMentionTargets?(sessionId: string, handles: readonly string[]): Promise<BotMentionTarget[]>
  /** Whether `sessionId` is a Bot main session with active in-flight dispatched work. */
  botMainHasActiveWork?(sessionId: string): boolean
  /** Whether `sessionId` is currently answering a cross-Bot or `@handle` hand-off turn. */
  botMainServingHandoff?(sessionId: string): boolean
  /** Whether `sessionId` is a Bot chat bound to an external channel (group or direct DM). */
  botMainChannelChat?(sessionId: string): boolean
  /**
   * Local `bot_work` session IDs whose work belonged to `sessionId` (or was handed off from it)
   * and has settled/reported back, so user continuation can resolve residual auto inbox cards.
   */
  botMainReportedWorkSessions?(sessionId: string): readonly string[]
  /** Whether the owning Bot of a `bot_main` session is currently paused. */
  botPaused?(botId: string): boolean
  /** Max concurrent sessions auto-resumed after an update restart (defaults to 2). */
  updateAutoResumeConcurrency?: number
  /** Whether `sessionId` is a local `bot_work` session owned by an active unfinished `BotRequest`. */
  botWorkHasActiveRequest?(sessionId: string): boolean
  /** Whether `sessionId` is linked to any non-deletable unfinished `BotRequest`. */
  botWorkHasUnfinishedRequest?(sessionId: string): boolean
  /** Whether a local `bot_work` session is linked only to superseded `BotRequest` attempts. */
  botWorkSuperseded?(sessionId: string): boolean
  /** Whether the linked Bot request is active, terminal, or not yet known (for startup-safe cleanup). */
  botWorkRequestState?(sessionId: string): BotWorkRequestState
  /** Whether BotManager already reports completion of local `workSessionId` back to `callerSessionId`. */
  botWorkReportsTo?(workSessionId: string, callerSessionId: string): boolean
  /** Whether a workflow, a Bot, another computer or the inbox still waits on the session. */
  sessionInUse?(sessionId: string): boolean
  /** Whether a session still waits on reporting work started on another computer. */
  hasOpenReportingDispatchFrom?(sessionId: string): boolean
  /** Whether a session still waits on reporting Bot work or outgoing Bot handoffs. */
  hasOpenReportingBotWorkFrom?(sessionId: string): boolean
  /** Whether a terminal of the session is open that ending it would take from the user. */
  terminalsOpen?(sessionId: string): Promise<boolean>
  /** Whether an SSH card of the session has an outcome that has not reached it yet. */
  sshOutcomeOwed?(sessionId: string): boolean
  /** The user, or what acts for them, stopped the session's running turn. */
  turnStopped?(sessionId: string): void
  /** 该本地会话是否正处于运行中的工作流步骤（阻止 idle in view 误释放引发失步）。 */
  workflowStepActive?(sessionId: string): boolean
  /** Resolves Bot `FromSession` metadata for attributing prompts inside its work sessions. */
  botWorkFrom?(bot: BotSessionRef, level?: BotGrantLevel): FromSession | null
  /** Fallback Bot work permission ceiling lookup from the Bot dispatch ledger (for legacy sessions). */
  botWorkPermission?(sessionId: string): RemoteSessionPermission | null
  /** Default visibility for a Bot's new project work sessions (`bot_private` or `project`). */
  botDefaultWorkVisibility?(botId: string, sessionId?: string): BotWorkVisibility
  /** Notifies BotManager when a local `bot_work` session's visibility changes in place. */
  onBotWorkVisibilityChanged?(sessionId: string, visibility: BotWorkVisibility): void
  /** Called when a local `bot_work` session pauses on a permission, question, plan, or elicitation. */
  botWorkPermissionRequested?(snapshot: BotWorkPermissionSnapshot): void
  /** Called when a local `bot_work` session's pending permission request settles. */
  botWorkPermissionSettled?(
    workSessionId: string,
    requestId: string,
    result: NonNullable<ToolEntry['permissionResult']>,
  ): void
  /** Called when a local `bot_work` session asks to access a desktop app via Computer Use. */
  botWorkComputerAppRequested?(info: {
    workSessionId: string
    workSessionTitle: string
    botId: string
    requestId: number
    app: ComputerApp
  }): void
  /** Called when a local `bot_work` session pauses on Computer Use setup/permissions. */
  botWorkComputerSetupRequested?(info: {
    workSessionId: string
    workSessionTitle: string
    botId: string
    requestId: number
    steps: ComputerSetupStep[]
  }): void
  /** Called when a local `bot_work` session's escalated Computer Use request settles. */
  botWorkComputerRequestSettled?(workSessionId: string, key: string): void
  /** A file the user sent in one of a Bot's chats, for the Bot's space to keep. */
  botChatFileSent?(
    sessionId: string,
    name: string,
    bytes: Uint8Array,
    mimeType?: string | null,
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
  /** Notifies BotManager when a local `bot_work` session emits turn activity or background-wait state changes. */
  onBotWorkActivity?(sessionId: string, kind: 'activity' | 'state'): void
  /** What a workflow step hears of its session; set once the task engine exists. */
  task?: TaskSessionHooksRef
  /** The workflow suggestions that wait for the user's answer in a session, which it counts. */
  cards?: {
    waiting(sessionId: string): number
    /** A turn started, so the suggestions that waited stop waiting on the session. */
    turnStarted(sessionId: string): void
  }
  /** Non-blocking Agent inbox store hooks for auto reports, blob retention, and deletion cleanup. */
  agentInbox?: {
    get?(id: string): AgentInboxItem | null
    hasTurnItem(sessionId: string, turnId: string, kinds?: readonly AgentInboxKind[]): boolean
    add(input: CreateAgentInboxItemInput): void
    blobHashesForSession(sessionId: string): Set<string>
    resolveOpenForSessions?(sessionIds: readonly string[], options?: ResolveAgentInboxOptions): void
    updateAutoArchiveSummaryMeta?(
      id: string,
      meta: { finished?: AgentInboxFinished; sessionArchived?: boolean },
    ): void
    setSessionArchived?(sessionIds: readonly string[], archived: boolean): void
    resolveOpenFailuresForScope?(
      scope: { routineId?: string; botId?: string; projectPath?: string },
      options?: {
        excludeSessionTurn?: { sessionId: string; turnId: string }
        label?: string
        outcome?: string
      },
    ): void
    removeForSessions(sessionIds: readonly string[]): void
  }
  /** Whether the Inbox sender behind `record` is muted (suppresses unread dot). */
  isSessionMuted?(record: Pick<SessionRecord, 'id' | 'routine' | 'task' | 'bot'>): boolean
  /** Optional turn-undo executor override for deterministic lifecycle concurrency tests. */
  applyTurnUndo?: typeof applyTurnUndo
  /** Shared hardened git command executor used by turn undo to verify live Git status. */
  gitExec?: Exec
  timings?: Partial<SessionTimings>
  now?: () => number
}
