// What the session tools are given and what they answer.

import type { AgentInboxArtifact, AgentInboxFact, AgentInboxLink } from '@shared/agent-inbox'
import type {
  AgentOptions,
  AgentStatus,
  KettuRole,
  RunningWork,
  SessionUsageItem,
  StillRunning,
  TurnWaitState,
} from '@shared/agent-host'
import type { BotAvatar, BotGrantLevel, BotHostTarget, BotWorkVisibility } from '@shared/bots'
import type {
  AgentLimitWindows,
  RemoteSessionPermission,
  RemoteStopFailure,
  RemoteStoppedSession,
  RemoteToolMarkReadResult,
  RemoteToolSwitchAgentResult,
} from '@shared/host-dispatch'
import type { Platform } from '@shared/platform'
import type { PermissionScope } from '@shared/routines'
import type { AutoArchiveSettings } from '@shared/session-auto-archive'
import type { SessionGoal } from '@shared/session-goal'
import type { StartedSessionLimits } from '@shared/started-sessions'
import type { AgentId, FromSession, SessionStatus } from '@shared/thread'
import type { HistoryPage } from '../carried-context'
import type { SessionDispatcher } from '../session-dispatcher'
import type { RaiseMode, WorkRaise } from '../bots/work-lifecycle'
import type { ModeRank, StartedScope } from '../started-mode'
import type { RemoteStopRefusal, RemoteStops } from '../sessions/remote-cascade'
import type { SessionToolErrorCode } from './errors'
import type { PluginSessionReach } from './plugin-caller'

/** A session's permission mode as the tools show it. */
export interface ToolMode {
  id: string
  name: string
}

/** Effective Bot work permission ceiling enforced on a session alongside its native harness mode. */
export type ToolSessionPermission = RemoteSessionPermission

/** A session's model and effort as the tools show them; null for one it does not list. */
export interface ToolChoices {
  model: ToolMode | null
  effort: ToolMode | null
}

export type ToolSessionOrigin = 'user' | 'subagent' | 'routine' | 'task' | 'bot_main' | 'bot_work'

/** What the tools show of a session; the manager's record and live view, narrowed. */
export interface ToolSession {
  id: string
  /** Underlying harness native session ID (e.g. copied from the sidebar), when known. */
  acpSessionId?: string | null
  title: string | null
  agentId: AgentId
  status: SessionStatus
  /** Live model-wait / stream-retry progress when the running turn is waiting on the model. */
  modelWait?: TurnWaitState | null
  /** Pending requests waiting for user input, approval, or decision (0/omitted when none). */
  waitingRequests?: number
  /** Active background work snapshot when detailed `RunningWork` entries are unavailable. */
  stillRunning?: StillRunning | null
  /** Active or paused native harness goal (e.g. Kimi Code), when present. */
  goal?: SessionGoal | null
  /** 会话失败或工作树被删除时的具体错误原因。 */
  error?: string | null
  /** 会话关联的工作树及分支已被删除，无法继续在原工作树执行。 */
  worktreeGone?: boolean
  /** Active Git worktree working directory when this session runs inside a worktree. */
  worktreePath?: string
  /** Active Git worktree branch name when this session runs inside a worktree. */
  worktreeBranch?: string
  updatedAt: number
  createdAt: number
  parentId: string | null
  /** The session it is a side chat of, whose tools it lists; a side chat is in no list itself. */
  sideOf?: string
  startedBy: string | null
  /** Off the sidebar, its own archive or a parent's. */
  archived: boolean
  /** Pinned by the user; absent when a paired computer's older version does not say. */
  pinned?: boolean
  projectPath: string
  /** The project's own path when `projectPath` is one of its additional folders. */
  projectOwner?: string
  /** Started with No project: its folder is its own scratch folder, not a project. */
  scratch?: boolean
  /** The Bot it belongs to, for a Bot's main chat and work sessions. */
  botId?: string | null
  /** Visibility state for `bot_work` sessions (`bot_private` or `project`). */
  botVisibility?: BotWorkVisibility
  /** Session origin used for loop guards and Bot main conversation routing. */
  origin?: ToolSessionOrigin
  /** Whether a routine session is allowed to spawn sub-sessions via `start_session`. */
  routineAllowSubsessions?: boolean
  /** Whether a routine session's running turn is the user's own, with nobody else's message in it. */
  routineOwnerTurn?: boolean
}

/** What start_session returns for a Bot, whose work goes through its queue and work record. */
export interface BotDispatchBridgeResult {
  requestId: string
  sessionId: string | null
  status: string
  targetHostName: string
  projectName: string
  /** Resolved working directory of the dispatched Bot work session (including Bot workspace). */
  projectPath?: string
  /** True when the Bot work session runs in the Bot's own workspace rather than a project. */
  workspace?: boolean
  branch: string | null
  /** Whether Kettu scheduled/started this Bot work session in an isolated git worktree. */
  worktree?: boolean
  error: string | null
  /** Optional mapped tool error code when status is `failed` (defaults to `not_allowed`). */
  errorCode?: SessionToolErrorCode
  /** The earlier work it waits for while queued. */
  waitsFor?: string | null
  /** Effective Bot work grant level enforced on the dispatched session. */
  level?: BotGrantLevel
  /** Effective Bot work scope level (`read`, `edit`, or `commands`). */
  scopeLevel?: PermissionScope['level']
  /** Explicit narrower mode requested at dispatch time, when any. */
  requestedMode?: string | null
}

export interface SessionToolsDeps {
  /** The session, or null for one Kettu does not list: a subagent, prepared or unknown. */
  info(sessionId: string): ToolSession | null
  /** Whether it may change nothing: a side chat that only looks, or a subagent of one. */
  looksOnly?(sessionId: string): boolean
  /** The project's top-level sessions and their sub-sessions, newest first. */
  list(projectPath: string): ToolSession[]
  /** Ordinary sessions of every local project, for list_sessions across projects. */
  listAll?(): ToolSession[]
  /** The latest agent message, whole, from memory or the stored thread. */
  lastReply(sessionId: string): Promise<string | null>
  /** `limit` of the session's turns ending before turn `before`, numbered from its first. */
  history(sessionId: string, before: number | undefined, limit: number): Promise<HistoryPage>
  /**
   * Sets the session's title; when `ownSession` is true (caller renaming itself), updates
   * `customTitle` directly, whereas for another session a user's title still wins.
   */
  rename(
    sessionId: string,
    title: string,
    options?: { ownSession?: boolean },
  ): boolean | void | Promise<boolean | void>
  /** Notifies host-side Bot request tracking after a paired-host session rename succeeds. */
  onRemoteRenamed?(hostId: string, sessionId: string, title: string): Promise<void>
  /** What ending the session and its sub-sessions would stop, for the ones with any. */
  work(sessionId: string): RunningWork[]
  /** Archives the caller once its running turn ends, unless that turn left work running. */
  archiveAfterTurn(sessionId: string, agentName: string, options?: { inboxItemId?: string }): void
  /** Writes the user-facing Inbox summary required before a top-level user session self-archives. */
  postAutoArchiveSummary?(
    sessionId: string,
    summary: {
      title: string
      context: string
      notDone?: string
      facts?: AgentInboxFact[]
      artifacts?: AgentInboxArtifact[]
      link?: AgentInboxLink
      suggestions?: string[]
    },
  ): Promise<{ id: string }>
  /** Resolves artifact metadata for output references in `archive_session` summaries. */
  resolveArtifactInfo?(
    projectPath: string,
    artifactId: string,
  ): Promise<{ title: string; kind?: string; version?: number } | null>
  /** Archives a session, not working, at once; its waiting reports go too. */
  archiveNow(sessionId: string, agentName: string): Promise<void>
  /** User auto-archive preferences from Settings › Conversation. */
  autoArchiveSettings?(): AutoArchiveSettings
  /** Restores an archived session back to the active session list (idempotent when unarchived). */
  unarchive(sessionId: string): Promise<void>
  /** 受控清除目标会话的未读标记（仅清未读，不清除待审批或错误状态）。 */
  markRead(sessionId: string, options?: { deferIfRunning?: boolean }): ToolMarkReadResult
  /** Starts a local session (same-project or cross-project) with its first prompt; returns its id. */
  start(
    callerId: string,
    params: {
      prompt: string
      title?: string
      agentId?: AgentId
      mode?: string
      options: Record<string, string | boolean>
      report: boolean
      /** The role it starts as, by its reference. */
      role?: string
      /** Absolute project path, or null for a scratch folder. */
      projectPath?: string | null
      /** Start in a worktree of its own. */
      worktree?: boolean
      /** Optional Git repositories to include when creating a multi-repo worktree. */
      repositories?: string[]
      /** Optional explicit base branch/ref for the new worktree. */
      baseBranch?: string
      /** Start an independent top-level session with no parent/startedBy or report link. */
      detach?: boolean
      /** 外部 MCP 发起时的来源展示名。 */
      externalTitle?: string
    },
  ): Promise<string>
  /**
   * The model and effort values a session the caller starts with the agent takes when none are
   * named: the caller's own with its agent, New session's remembered ones with another.
   */
  carried(callerId: string, agentId: AgentId): Record<string, string | boolean>
  /** The agent's cached options, which list its models and their efforts; null before a read. */
  agentOptions(agentId: AgentId): AgentOptions | null
  /**
   * Whether the agent's raw native options cache has been populated; defaults to
   * `agentOptions(agentId) !== null`. Used to avoid skipping official option probes when
   * custom provider models are already merged into `agentOptions`.
   */
  hasRawOptions?(agentId: AgentId): boolean
  /** Whether the agent's cached options are stale due to an external config change. */
  optionsStale?(agentId: AgentId): Promise<boolean>
  /** Reads the agent's options in a hidden session, as New session does for a new agent. */
  readOptions(agentId: AgentId): Promise<void>
  /** A session's model and effort, from memory or its stored thread. */
  choices(sessionId: string): Promise<ToolChoices>
  /** Whether a started session's first message waits in its paused queue for the user. */
  held(sessionId: string): boolean
  /**
   * Prompts a target session, or queues the prompt while it works; with `now`, sends
   * a queued prompt on at once as Send now does.
   */
  send(sessionId: string, text: string, from: FromSession, now: boolean): Promise<ToolDelivery>
  /**
   * Switches an idle local session's agent, model, effort, speed tier, or permission mode in place,
   * preserving its session ID, history, worktree, and parent-child link, and optionally sending a
   * follow-up prompt right after.
   */
  switchAgent?(sessionId: string, params: ToolSwitchAgentParams): Promise<ToolSwitchAgentResult>
  /**
   * Stops a session's active turn and clears its queued turns; when `cascade` is true, also stops
   * nested subagents, descendant sessions, and running background tasks so archiving can succeed
   * immediately afterward. What the stopped sessions started on paired computers is stopped too,
   * unless `refusal` gives a reason not to.
   */
  stop(sessionId: string, cascade: boolean, refusal?: RemoteStopRefusal): Promise<ToolStopResult>
  /** Notifies work tracking that `stop_session` is starting for a local or remote target. */
  beginStop?(params: {
    callerSessionId: string
    targetHostId: string | null
    sessionId: string
    cascade: boolean
  }): string
  /**
   * Finalizes work tracking once `stop_session` succeeds, cancelling matching work requests and
   * suppressing pending or queued completion reports. Tells what it stopped on other computers.
   */
  finishStop?(params: {
    stopId?: string
    callerSessionId: string
    targetHostId: string | null
    sessionIds: readonly string[]
    cascade: boolean
  }): Promise<RemoteStops>
  /** Releases a `beginStop` guard if `stop_session` fails before stopping the target. */
  cancelStop?(stopId: string): void
  /** Reconciles matching unfinished remote Bot work when a remote stop/archive confirms not_found. */
  reconcileMissingRemoteWork?(
    hostId: string,
    sessionId: string,
    options?: { callerBotId?: string | null; archive?: boolean },
  ): Promise<{ reconciled: number; requestIds: string[]; archived: boolean }>
  /**
   * Removes already-queued completion reports from `stoppedSessionIds` waiting in
   * `targetSessionId`'s inter-session channel or composer queue.
   */
  dropPendingReports?(
    targetSessionId: string,
    stoppedSessionIds: readonly string[],
    hostId?: string | null,
  ): number
  /** The sessions the caller started, for the limits. */
  started(callerId: string): ToolSession[]
  /** Live or stored context usage for sessions, for own get_session and idle child summaries. */
  usages?(sessionIds: readonly string[]): Promise<SessionUsageItem[]>
  /** The limits the host's settings set now. */
  limits(): StartedSessionLimits
  /** The caller's title for a label in another thread, "Untitled session" when it has none. */
  name(sessionId: string): string
  /** The display name of the session's agent, as the notice an archive leaves shows it. */
  agentName(sessionId: string): string
  /** An agent's display name, which the history tool labels its turns with. */
  agentLabel(agentId: AgentId): string
  /** The host's agents as Settings lists them, for list_agents and the agent a start names. */
  agents(): AgentStatus[]
  /** The agents' cached plan windows, never read anew for this. */
  planLimits?(agentId?: AgentId): AgentLimitWindows
  /** Whether the session came through a channel, which plan limits are kept from. */
  cameThroughChannel?(sessionId: string): boolean
  /** 宿主设置的默认 Agent（外部 MCP 未指定 agent 时用于兜底）。 */
  defaultAgent?(): AgentId | null
  /** The roles a session can start as. */
  roles(): Promise<KettuRole[]>
  /** The role a reference names; null when none does. */
  role(ref: string): Promise<KettuRole | null>
  /** A session's permission mode, from memory or its stored thread. */
  mode(sessionId: string): Promise<ToolMode | null>
  /** Effective Kettu Bot work permission ceiling enforced on a local session, when any. */
  permission?(
    sessionId: string,
  ): Promise<ToolSessionPermission | null> | ToolSessionPermission | null
  /** Fallback Bot work permission lookup from the Home Host Bot ledger (local or remote session). */
  botWorkPermission?(sessionId: string, hostId?: string | null): ToolSessionPermission | null
  /** The rank the caller's mode holds the sessions it starts to; null when Kettu cannot rank it. */
  starterRank(sessionId: string): ModeRank | null
  /**
   * Server-authoritative inheritance scope between `callerId` and the target project/host.
   */
  inheritanceScope?(
    callerId: string,
    target?: { projectPath?: string | null; hostId?: string | null },
  ): StartedScope
  /** What the user lets plugins do with sessions; without it one that calls has the least. */
  plugins?(): PluginSessionReach
  /** Whether `agentId` currently supports Full access on this host. */
  offersFullAccess?(agentId: AgentId): boolean
  /** Whether Kettu-managed interactive permission modes are enabled for Pi (off by default). */
  piPermissionModes?(): boolean
  /** The mode the user set for an agent's new sessions in Settings › Agent. */
  startMode(agentId: AgentId): string | undefined
  /**
   * The permission mode an agent's new session starts in when Settings › Agent sets none,
   * resolved in the caller's working folder; falls back to `defaultMode(harness)`.
   */
  defaultMode?(agentId: AgentId, callerId: string): Promise<string | null>
  /** Cross-host dispatch; without it only the local host is a target. */
  dispatcher?: SessionDispatcher
  /** The Bot a main chat or work session belongs to; null for any other session. */
  botIdOfSession?(sessionId: string): string | null
  /**
   * Whether a Bot work session works in the Bot's own folder rather than a project; such a session
   * is the first hop of its work and may start work in a granted project like the main chat.
   */
  botFolderWork?(sessionId: string): boolean
  /** The level work in `botId`'s own folder was given; null for any other session. */
  botFolderWorkLevel?(sessionId: string, botId: string): BotGrantLevel | null
  /**
   * Whether `callerSessionId` is an owner-direct Bot chat holding an existing `full` grant for
   * the Bot work order at `(targetHostId, sessionId)`, allowing in-place permission elevation.
   * With `raise`, whether the order may go as far as that mode now; fails while other work is
   * changing files in its folder.
   */
  botCanElevateWork?(
    callerSessionId: string,
    targetHostId: string | null,
    sessionId: string,
    raise?: RaiseMode,
  ): Promise<boolean> | boolean
  /**
   * How far the Bot's grants let a switch of its own work go, no further than that work was given;
   * null for any other session.
   */
  botWorkSwitchLevel?(
    callerSessionId: string,
    targetHostId: string | null,
    sessionId: string,
  ): Promise<BotGrantLevel | null>
  /**
   * Elevates a Bot work order's recorded permission ceiling in place after
   * `switch_session_agent` switches its session mode under an existing `full` grant. False when
   * the order may not go that far any more; it has not changed then.
   */
  elevateBotWorkPermission?(params: WorkRaise): Promise<boolean> | boolean
  /**
   * Readies a session to be switched for a raise (`start`), or puts one whose order was not raised
   * back at its level (`undo`). False when it cannot be; after a `start` that failed, the session
   * must not be switched.
   */
  keepBotWorkToOrder?(step: 'start' | 'undo', params: WorkRaise): Promise<boolean>
  /** Has the turns of a session here wait while it is switched for a raise, until the answer is called. */
  holdBotWorkTurns?(sessionId: string): () => void
  /**
   * The level a Bot's session reaches the user's own sessions in a project at, from the Bot's
   * grants and where the caller's work came from; null when no grant covers the project.
   */
  botUserSessionLevel?(
    callerId: string,
    target: { hostId: string | null; projectPath: string; platform?: Platform },
  ): BotGrantLevel | null
  /**
   * Shows the missing-grant card for a project; null once the user granted it, otherwise what
   * to tell the agent (denied, still waiting, or no card could be shown).
   */
  requestBotGrant?(
    callerId: string,
    target: { hostId: string | null; projectPath: string },
    level: BotGrantLevel,
    reason: string,
  ): Promise<string | null>
  /** Whether `callerId` is a personal owner-direct `bot_main` conversation (not external channel/webhook/work). */
  isOwnerDirectBot?(sessionId: string): boolean
  /**
   * Whether `sessionId` is currently running a turn initiated directly by a human user prompt in a
   * regular user session (never unattended, delegated, inter-session, report, routine, task,
   * external channel, or Bot turns). Fail-closed when omitted.
   */
  isDirectUserTurn?(sessionId: string): boolean
  /** Whether the session works for a workflow step that waits for the user's answer. */
  stepAsksUser?(sessionId: string, hostId: string | null): boolean
  /** Toggles a local `bot_work` session's visibility (`bot_private` ↔ `project`) in place. */
  setBotWorkVisibility?(sessionId: string, visibility: BotWorkVisibility): void
  /** The Bot's name and avatar, which head its message in the user's session. */
  botSender?(botId: string): { name: string; avatar?: BotAvatar } | null
  /** Sends a Bot's message into one of the user's sessions on this host, as a turn of its own. */
  sendFromBot?(
    sessionId: string,
    text: string,
    from: FromSession,
    options?: { now?: boolean },
  ): Promise<ToolDelivery>
  /**
   * Sends a follow-up to the session running a job the caller handed to a Bot while that job is
   * open; null when the target runs no job the caller handed over.
   */
  handoffFollowUp?(
    callerSessionId: string,
    targetSessionId: string,
    text: string,
    now?: boolean,
  ): Promise<ToolDelivery | null>
  /** Sends a follow-up to a remote Bot session started via cross-host `handoff_to_bot`. */
  remoteHandoffFollowUp?(
    callerSessionId: string,
    hostId: string,
    targetSessionId: string,
    text: string,
    now?: boolean,
  ): Promise<ToolDelivery | null>
  /**
   * 显式重新武装处于终态或已归档的 Bot 工作任务，供 `send_message` 返工使用；
   * 返回幂等回滚句柄，供后续消息投递失败时恢复任务原状态。
   */
  rearmBotWork?(
    targetHostId: string | null,
    sessionId: string,
  ): Promise<{ rollback(): Promise<void> } | null>
  /**
   * Whether BotManager already reports completion of `(targetHostId, sessionId)` back to
   * `callerSessionId`, so generic inter-session reporting should be suppressed.
   */
  botReportsWorkTo?(
    targetHostId: string | null,
    sessionId: string,
    callerSessionId: string,
  ): boolean
  /**
   * Keeps whether the Bot chat wants a report on work it sent a follow-up to; `rearmed` when that
   * reopened ended work.
   */
  botFollowUpReport?(
    targetHostId: string | null,
    sessionId: string,
    options: { report: boolean; rearmed: boolean },
  ): void
  /** Notes that `sessionId`'s active turn handed reporting work out. */
  noteWorkDelegated?(sessionId: string): void
  /** Whether the session's agent has `handoff_to_bot` now. */
  canHandOff?(sessionId: string): boolean
  /**
   * Originating session ID of the workflow task that owns `sessionId` as a step session (on
   * `hostId` when remote, or locally when null/omitted); null when not a workflow step or the task
   * was not started from a session.
   */
  workflowStepInitiator?(sessionId: string, hostId?: string | null): string | null
  /** Lists authorized computers, projects, and extra folders for a Bot main session. */
  botTargets?(botId: string, sessionId: string): Promise<BotHostTarget[]>
  /** Routes `start_session` from a Bot main conversation through Bot quotas, queue, and ledger. */
  botDispatch?(params: {
    botId: string
    hostId: string | null
    projectPath: string
    /** True when the work runs in the Bot's own workspace rather than a sidebar project. */
    workspace?: boolean
    title: string
    prompt: string
    agentId?: AgentId
    model?: string | null
    effort?: string | null
    mode?: string
    serviceTier?: string
    /** Optional explicit role reference forwarded from `start_session(role: ...)`. */
    role?: string
    worktree?: boolean
    /** The Bot passed `worktree: false`; followed only where the project's setting allows it. */
    currentBranch?: true
    repositories?: string[]
    /** Optional explicit base branch/ref for the new worktree. */
    baseBranch?: string
    /** Optional visibility override (`bot_private` or `project`). */
    visibility?: BotWorkVisibility
    sourceSessionId: string
    /** The caller is a Bot work session in the Bot's own folder, not the main chat. */
    fromFolderWork?: true
    /** An earlier request this work redoes. */
    retryOf?: string
    /** Earlier work that must be done before this work starts. */
    after?: string
    /** Wake the chat only when the work fails, expires or needs an answer. */
    report?: false
  }): Promise<BotDispatchBridgeResult>
  now?(): number
}

/** How a message reached a session; `reason` says why one asked to go now was queued instead. */
export interface ToolDelivery {
  delivered: 'sent' | 'queued' | 'steered' | 'interrupted'
  reason?: string
}

/** A stopped child session or nested subagent reported by `stop_session`. */
export interface StoppedSessionRef {
  id: string
  title: string
}

/** Result of stopping a session and optionally cascading into its descendants. */
export interface ToolStopResult {
  stoppedTurn: boolean
  clearedQueue: number
  stoppedSubagents: StoppedSessionRef[]
  stoppedSessions: StoppedSessionRef[]
  stoppedTasks: string[]
  /** Descendants on paired computers, and those there that could not be stopped. */
  remoteStopped?: RemoteStoppedSession[]
  remoteFailed?: RemoteStopFailure[]
  alreadyIdle: boolean
}

/** 受控标记会话已读的返回结果。 */
export type ToolMarkReadResult = RemoteToolMarkReadResult

/** Parameters for switching an existing session's agent or options in place via `switch_session_agent`. */
export interface ToolSwitchAgentParams {
  agentId: AgentId
  options?: Record<string, string | boolean>
  mode?: string
  maxRank?: ModeRank
  summarize?: boolean
  text?: string
  from?: FromSession
  botUserSession?: boolean
  /** Runs once the switch is made and before any message goes, so its turn has the new permissions. */
  beforeSend?: () => Promise<void>
}

/** Result of switching an existing session's agent or options in place via `switch_session_agent`. */
export type ToolSwitchAgentResult = RemoteToolSwitchAgentResult

/** The tool's view of a status; a session waiting to sign in reads as failed, which needs the user. */
export type ToolSessionStatus =
  'starting' | 'ready' | 'running' | 'awaiting_permission' | 'failed' | 'closed'

/** Whether a session can be started with an agent now, as list_agents shows it. */
export type ToolAgentStatus = 'ready' | 'needs_sign_in' | 'installing' | 'not_installed' | 'failed'

export interface StartCandidate {
  status: SessionStatus
  startedBy: string | null
  archived?: boolean
}

export type StartLimitInfo =
  { kind: 'working'; limit: number } | { kind: 'unarchived'; limit: number; count: number }

export interface SessionContextUsage {
  used: number
  size: number | null
  percent: number | null
}

export type IdleChildContextUsage = SessionContextUsage

export interface IdleChildSummary {
  id: string
  title: string
  agent: AgentId
  status: ToolSessionStatus
  updated_at: string
  context_usage: SessionContextUsage | null
}

export interface ResolvedToolMode {
  mode: ToolMode | null
  nativeMode: ToolMode | null
  permission: {
    level: BotGrantLevel
    scope_level: PermissionScope['level']
    effective_mode: string
    requested_mode?: string
    enforced_by: 'kettu_ceiling' | 'harness_native'
  } | null
  text: string
}

export interface SessionActiveWork {
  waitingRequests: number
  runningWork: string[]
}

export interface ChildSlotReservation {
  ownerId: string
  kind: 'start' | 'unarchive'
  replacingIds: Set<string>
}

export interface StartFailureRecord {
  failures: number[]
  cooldownUntil: number
  lastError: string
}
