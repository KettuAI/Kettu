// What the session manager keeps in memory about a session and what runs in it.

import type { CachedDiscoveryEntry, ImportSource } from '../session-import/discovery-service'
import type {
  ContextBreakdown,
  LastTurnLimit,
  PlanProgress,
  StartNotice,
  StillRunning,
} from '@shared/agent-host'
import type { HarnessId } from '@shared/agents'
import type { SessionAlwaysAllowAction, TaskPermissionPolicy } from '@shared/permission-modes'
import type { BrowserOriginDecision } from '@shared/browser'
import type { ControlOutcome } from '@shared/control'
import type { ComputerAppDecision } from '@shared/computer-use'
import type { PortDevice } from '@shared/remote/device'
import type { BotGrantLevel } from '@shared/bots'
import type { PermissionScope } from '@shared/routines'
import type {
  AgentId,
  CompactionTrigger,
  ConfigOption,
  FromDevice,
  FromSession,
  InterSessionKind,
  Patch,
  PendingElicitation,
  PendingQuestion,
  PendingSessionProvider,
  PermissionOption,
  PlanItem,
  QueuedPrompt,
  SessionProviderView,
  StopReason,
  ThreadState,
  ToolEntry,
  UserContent,
} from '@shared/thread'
import type { SessionBridgeLease } from '../providers/adapters'
import type { WorkflowCardTool } from '@shared/mcp-call'
import type { ReplayKeeper } from '../artifacts/entries'
import type { BotTargetAccessAnswer } from '../bots/tools'
import type { AgentConnection, PermissionAnswer, SessionTarget } from '../connection'
import { pathKey } from '../paths'
import type { FolderServer, FolderSettings } from '../project-settings'
import type { AgyAutoCompactState } from '../acp/agy-compact'
import type { AutoCompactPolicy } from '../auto-compact/effective-window'
import type { BackgroundCompactTrigger } from './compact-usage'
import type { LastRequest as SessionLastRequest } from '@shared/model-requests'
import type { ModeRank, StartedScope } from '../started-mode'
import type { SessionRecord } from '../storage'
import type { MarkerSuggestStatus } from '../next-message-marker'
import type { ToolActivity } from '../session-activity'
import type { TurnScope } from '../session-updates'
import type { PositionedEntry, StoredBlob } from '../threads/model'
import type { CacheSample } from '@shared/prompt-cache'
import type { HeldItem } from './running-file'

/** Bot 汇报/唤醒回合的保守型静默超时监测状态。 */
export interface SilentStallState {
  timer: ReturnType<typeof setTimeout> | null
  /** 当前发送尝试是否已观测到真实流式输出、思考、工具调用、权限请求或后台活动。 */
  active: boolean
  /** 本回合已执行的静默唤醒重试次数（上限为 1 次）。 */
  retries: number
  /** 唤醒 `runTurn` 中 `Promise.race` 的静默触发回调。 */
  onStall: (() => void) | null
}

export type Failure = (
  | { action: 'create' }
  | { action: 'load' }
  | { action: 'resume' }
  | {
      action: 'prompt'
      content: UserContent[]
      entryId: string | null
      interSession?: InterSessionKind
    }
) & { codexProvider?: boolean }

/** The port that sent a turn and the paired device it served then, null for a window's. */
export interface TurnSender {
  portId: string
  device: PortDevice | null
  /** It set the session's work off, but sent none of its turns: only its browser is used. */
  followed?: true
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
  /** The most input tokens one of its requests had, cached ones included; absent until one says. */
  peakContextTokens?: number
}

/** 回合取消链路的关键阶段单调时间戳（毫秒），用于定位停止卡顿阶段（#4721 / #4722）。 */
export interface TurnCancelTrace {
  requestedAt: number
  dispatchedAt: number | null
  dispatchOutcome: 'sent' | 'raced' | 'failed' | 'no_connection' | 'before_prompt' | null
  promptExitedAt: number | null
  promptOutcome: string | null
  fallbackTriggered: boolean
}

export function elapsedCancelMs(start: number, end: number): number {
  return Math.max(0, Math.round(end - start))
}

/** Resets per-segment waiting-background markers when a turn resumes work or takes a follow-up. */
export function resetWaitSegment(
  turn: Turn,
  now: number,
  options?: { spontaneous?: boolean; ownerReportTurn?: boolean },
): void {
  turn.segmentStartedAt = now
  turn.settledByWait = false
  turn.notifiedByWait = false
  turn.reportedByWait = false
  turn.waitingTurnEndId = null
  turn.hadOutput = false
  if (options?.spontaneous !== true) {
    turn.userAttended = false
    turn.ownerReportTurn = options?.ownerReportTurn === true
    turn.delegatedWork = false
    turn.resumedQuietWhileWaiting = false
    turn.userSteered = false
  }
  turn.waitSpontaneousWake =
    options?.spontaneous === true && (turn.waitReported?.size ?? 0) > 0 ? true : undefined
}

/** Captures the active model, provider, and agent when a turn dispatches its prompt. */
export function noteTurnModel(
  live: Live,
  turn: Turn,
  model: string | null,
  codexModel: string | null,
): void {
  const activeModel = live.record.provider?.model ?? model ?? live.record.model ?? null
  turn.ranModel = activeModel?.trim() ? activeModel : null
  turn.ranProviderId = live.record.provider?.providerId ?? null
  turn.ranAgentId = live.record.agentId
  if (codexModel !== null) turn.codexModel = codexModel
}

/** Optional model/provider/agent fields persisted onto `turn_end` entries. */
export function turnEndModelFields(turn: Pick<Turn, 'ranModel' | 'ranProviderId' | 'ranAgentId'>): {
  model?: string
  providerId?: string
  agentId?: AgentId
} {
  return {
    ...(turn.ranModel ? { model: turn.ranModel } : {}),
    ...(turn.ranProviderId ? { providerId: turn.ranProviderId } : {}),
    ...(turn.ranAgentId ? { agentId: turn.ranAgentId } : {}),
  }
}

/** The level a message from outside runs at, with Kettu's gate for it and the one it replaced. */
export interface OutsideTurn {
  level: BotGrantLevel
  /** Whom it answers, by which its level is measured again when the owner lowers it. */
  sender: { role?: string; chatId?: string }
  running: boolean
  before: PermissionScope | null
  applied: PermissionScope | null
  /** Whether the agent's mode was set for it already. */
  set?: true
  /** Helpers at work since before it, which the owner or someone at full access had started. */
  trusted: string[]
  /** Whether something waits for the helpers it left. */
  held?: true
}

/** Outcome of a single attempt to steer a queued prompt into the active turn. */
export type SteerOutcome = 'steered' | 'promptRequired' | 'deferred' | 'blocked' | 'cancelled'

export interface Turn {
  /** Stable host-generated identifier for this turn (used to deduplicate auto inbox reports). */
  turnId: string
  startedAt: number
  /** Start of the active reply segment, reset on wakeup or follow-up after background wait. */
  segmentStartedAt: number
  /** Whether the current reply segment already emitted `turn_end` upon entering background wait. */
  settledByWait: boolean
  /** Whether the current reply segment already marked unread / sent `turn-ended` attention on wait. */
  notifiedByWait: boolean
  /** Whether the current reply segment already fired a delayed waiting-background parent report. */
  reportedByWait: boolean
  /**
   * Callers (`starterId -> entryId`) that already received a waiting-background report for that
   * entry without subsequent new output on the same entry.
   */
  waitReported?: Map<string, string>
  /** Set when leaving `waitingBackground` spontaneously after a wait report so new output clears it. */
  waitSpontaneousWake?: boolean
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
  /**
   * Ordered user entry ids (opening prompt, steered inter-session prompts, or prior segment
   * entries before a waiting-background reset) whose senders asked for a turn-end report.
   */
  reportEntryIds?: string[]
  /** Set when `stop_session` cancels this turn so no redundant stop report wakes the caller. */
  suppressReport?: boolean
  /** Set when Kettu ends a turn that had finished its reply and only waited on background work. */
  endedFromWait?: boolean
  /** 本轮正常结束后保持已读（不置未读与提醒）；若期间出现人工输入、审批阻塞或报错则失效。 */
  markReadOnEnd?: boolean
  /** True once a human user sent or steered a message during this running turn. */
  userInterrupted?: boolean
  /** True when finishTurn scheduled an agent-requested auto-archive after a clean turn end. */
  autoArchiveScheduled?: boolean
  /** Callback registered by `endTurn` to emit one completion notice once auto-archive settles. */
  autoArchiveNotify?: (outcome: 'archived' | 'failed', inboxItemId?: string) => void
  /** The window or device that sent the message, which a failed turn gives it back to. */
  portId: string | null
  ended: boolean
  cancelRequested: boolean
  /** True when the user explicitly stopped this turn (Stop / Esc) rather than an internal cancel. */
  userCancelled?: boolean
  /** True when this turn carries an immediate workflow-step stop so trailing queue items stay paused. */
  stepStopped?: boolean
  /** Latest own-user message text that started or joined this turn (for workflow stop intent). */
  lastUserText?: string | null
  /** Whether `connection.prompt(...)` has been dispatched for the current attempt (or an agent turn). */
  promptDispatched?: boolean
  /** Queued item ids that asked to steer before `promptDispatched` became true. */
  deferredSteers?: Map<string, { quickReply?: true }>
  /** What must finish before the agent gets the prompt; the turn fails when it does. */
  ready?: Promise<void>
  /** Whether its message goes to the agent (`giving`) or got there (`given`); unset before. */
  handover?: 'giving' | 'given'
  /** The queued items it took. */
  took?: string[]
  /** Artifact comment batch ids started or steered into this exact turn. */
  commentBatchIds?: Set<string>
  /** The inter-session items it sends as one, each with its entry in the thread. */
  batch?: HeldItem[]
  /** Messages the agent took for its next step and has not read yet. */
  unread?: HeldItem[]
  /** The Routine runs whose prompts it carries; `joined` when it was not theirs to start. */
  routineRuns?: { itemId: string; runId: string; joined: boolean }[]
  /** How it ended, for a run whose prompt is read only after that. */
  routineEnd?: { stopReason: StopReason | null }
  /** 取消请求发出后的阶段耗时追踪记录，在 endTurn/failTurn 收敛时消费并输出日志。 */
  cancelTrace?: TurnCancelTrace
  fallback: ReturnType<typeof setTimeout> | null
  /** Aborts an in-flight poisoned-process backoff timer immediately on cancel, close, or shutdown. */
  agyPoisonRetryAbort?: (() => void) | null
  /** Bot 汇报/唤醒回合的保守型静默超时探针状态；普通回合或未启用时为 null。 */
  silentStall: SilentStallState | null
  /** Epoch ms of the latest substantive turn activity (prompt dispatch, output chunk, or tool end). */
  lastActivityAt: number
  /**
   * Epoch ms of the latest reply or thought text of the response under way, or null when the agent
   * has yet to write since the prompt, a steered message or its latest tool call.
   */
  lastOutputAt: number | null
  /** Lazy timer that surfaces `modelWait` when a running turn goes silent without active tools. */
  modelWaitTimer: ReturnType<typeof setTimeout> | null
  /** Wall-clock ms when `modelWaitTimer` is scheduled to fire, avoiding churn during streaming. */
  modelWaitDueAt: number
  /** The agent reported a request of the session's thread during the turn. */
  requested: boolean
  /** The agent started it between the host's turns, with no message, and says when it ends. */
  byAgent: boolean
  /** 本回合启动前上一轮留下的限额窗口信息（`openTurn` 清除 `lastTurn` 前捕获，用于判定同窗口重复失败）。 */
  priorLimit: LastTurnLimit | null
  /**
   * Non-false when this turn carries an inter-session message or passive notification/report:
   * `'notification'` for passive child completion reports and non-directive notifications,
   * `'directive'` for active follow-up task instructions (e.g. `send_message`).
   */
  interSession: false | InterSessionKind
  /** True when a user explicitly retried a failed `bot_work` turn and may recreate a removed clean worktree. */
  recoverGoneWorktree?: boolean
  /** Trailing `turn_failed` notice id from a manual retry so an output-free re-failure updates in place. */
  retryNoticeId: string | null
  /** Whether the turn added visible output, work, or steered input to the thread. */
  hadOutput: boolean
  /** True once the human user directly steered a message in Kettu during this turn. */
  userAttended?: boolean
  /** True once a direct user prompt steered into this running turn (clears report-turn suppression). */
  userSteered?: boolean
  /** True once this turn (or wait segment) started or messaged reporting work. */
  delegatedWork?: boolean
  /** True when this turn resumed an interrupted turn that was quiet while waiting on open work. */
  resumedQuietWhileWaiting?: boolean
  /** True when this turn was woken by a completion report from the owner's own work/subsession. */
  ownerReportTurn?: boolean
  /** True once this turn explicitly posted a `failed` item via `post_inbox`. */
  postedFailedInbox?: boolean
  /** Told once it has ended, as an edit from a message waits for the turn it stops. */
  ends: (() => void)[]
  /** The next message the agent's tool suggested in the turn, shown once it ends normally. */
  suggestion: string | null
  /** Next-message suggestion outcome extracted from a hidden reply-tail marker. */
  markerSuggestion: { text: string | null; status: MarkerSuggestStatus } | null
  /** Provider turn id reported when the turn finished (e.g. Codex turn id for `thread/sample`). */
  providerTurnId: string | null
  /** Codex model active when this turn dispatched its prompt, for compaction recovery tracking. */
  codexModel?: string | null
  /** Model, provider, and agent active when this turn dispatched its prompt. */
  ranModel?: string | null
  ranProviderId?: string | null
  ranAgentId?: AgentId
  /** Snapshot and observed events for post-turn prompt cache hit-drop evaluation. */
  cacheCheck: TurnCacheCheck
  /** Kettu-initiated automatic `/compact` turn triggered to recover from context overflow. */
  autoCompact?: {
    replay?: {
      content: UserContent[]
      written: UserContent[]
      entryId: string | null
      portId: string | null
      interSession: false | InterSessionKind
      userTurn: boolean
      channelTurn?: boolean
    }
    chosen?: boolean
    chosenInterSession?: boolean
    noticeId?: string | null
    reason?: string | null
  }
}

/**
 * An in-flight Kettu-initiated background `/compact`: either Antigravity's post-turn context
 * threshold compaction (`trigger: 'threshold'`) or the user's idle cache-expiry compaction
 * (`trigger: 'idle'`). Runs outside normal turn status transitions so it never wakes parent Bots
 * or emits spurious turn notifications, and yields immediately when user input or teardown arrives.
 */
export interface ProactiveCompactRun {
  trigger: BackgroundCompactTrigger
  connection: AgentConnection
  acpSessionId: string
  aborted: boolean
  cancelling: boolean
  /** Compaction entry ids created while this run was active so settlement only touches its own. */
  entryIds: Set<string>
  promise: Promise<void>
}

/** What `sessions.prepare` asks for: the agent and where the session will work. */
export interface PrepareParams {
  agentId: AgentId
  projectPath: string | null
  /** The project it is started from, when others may have the folder too. */
  projectOwner?: string
  parentId?: string
  provider?: SessionProviderView | null
  explicitOfficial?: boolean
}

/** Bot-owned metadata attached to a prepared `bot_main` session to enforce strict Bot isolation. */
interface BotPreparedMeta {
  botId: string
  chatId: string | null
  workspaceDir: string
  workspaceScoped: boolean
  level: BotGrantLevel
  inheritAgentMode: boolean
  mode: string | null
  outside: boolean
  autoTitle: boolean
  botModeChosen: boolean
  model: string | null
  effort: string | null
}

/** A session opened for a window's New session or Bot blank chat, outside the index until send. */
export interface Prepared {
  portId: string
  /** The agent, folder and parent it was asked for, so a request for the same one reuses it. */
  key: string
  params: PrepareParams
  /** Present only for prepared sessions belonging to a Bot blank chat (`origin: 'bot_main'`). */
  bot?: BotPreparedMeta
  openedAt: number
  notices: StartNotice[]
  /** Settles once its values are set; rejects as the prepare fails. */
  opening: Promise<void>
  /** Its scratch folder was made for it, so it goes with it while still empty. */
  scratch: boolean
  /** Whether `newSession` was launched with the harness full-access flag. */
  fullAccess: boolean
  /** Whether this prepared session followed the agent's native permission mode without a Kettu override. */
  followNativeMode?: boolean
  /** Whether an external config file change triggered a refresh right before this prepare opened. */
  externalConfigChanged?: boolean
  /** Resolves once an in-flight `adopt` either claims this session or declines it. */
  adopting: Promise<void> | null
  unwatch: (() => void) | null
  /** Host-side safety-net idle expiry timer for Bot prepared sessions. */
  idleTimer?: ReturnType<typeof setTimeout> | null
}

/** A window's prepared sessions: the one New session shows, and the one opening in its place. */
export interface PreparedSlot {
  current: Live | null
  next: Live | null
  /** The agent's settings changed since `current` opened, so a send waits for `next`. */
  stale: boolean
  /** The window's last prepare, which its agent refused until it signs in, as it asked for it. */
  refused: PrepareParams | null
}

/** A window's Bot blank-chat prepared sessions, isolated from `preparedSlots` so split panes never clash. */
export interface BotPreparedSlot {
  current: Live | null
  next: Live | null
  /** The agent's settings changed since `current` opened, so a send waits for `next`. */
  stale: boolean
}

export interface PendingRequest {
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
  /** Whether Kettu's command-safety heuristic flagged this request as high-risk/destructive. */
  heuristicRisky: boolean
  /** Kettu-synthesized session-level "Always allow in this session" metadata when offered. */
  sessionAllow?: {
    allowOnceId: string
    action: SessionAlwaysAllowAction
  }
  /** Kettu-synthesized Bot-scoped persistent MCP tool authorization metadata when offered. */
  botMcpAllow?: {
    botId: string
    server: string
    tool: string
    allowOnceId: string
  }
  answer(answer: PermissionAnswer): void
}

/** The mode asked for a session somebody but the user starts, and the rank its starter has. */
export interface StartedModeAsk {
  starter: ModeRank | null
  wanted: string | null
  /** A plugin whose sessions stop at Auto, and at the agent's own mode: held as any other start. */
  toAuto?: true
}

/**
 * The mode of a session another session's agent, plugin, or workflow started: the starter's
 * server-verified rank (null for an unranked harness), the mode it asked for, the server-verified
 * host/project scope relationship, and the resolved ceiling once the agent's own mode is known.
 */
export interface StartedModeHold {
  starter: ModeRank | null
  wanted: string | null
  scope: StartedScope
  ceiling: ModeRank | null
  /**
   * A plugin starts it: it begins in the mode the user's own new session of the agent would, and
   * goes no further than `starter`, or than that mode when the user set none for the plugin.
   */
  byPlugin?: true
}

export interface PendingRestart {
  /** Its agent is being ended and opened again; before that it waits for what runs to end. */
  running: boolean
  /** The user chose to stop what runs, so nothing the agent does on its own holds it back. */
  now: boolean
  /** The restart stopped the turn, which paused a queue that was not paused before. */
  unpause: boolean
  /** Send now chose the first queued prompt as the turn ended. */
  sendNext: boolean
  /** Checks again whether it can start, for an end that nothing else tells of. */
  timer: ReturnType<typeof setInterval> | null
  since: number
}

export interface Live {
  id: string
  record: SessionRecord
  costFromTurns?: boolean
  /** Bot chat id (`BotChat.id`) used to resolve initial `<kettu-bot-context>` before `chat.sessionId` binds. */
  botChatId?: string
  /** The library as the agent last attached with it, from `SessionMcp.libraryPrint`. */
  libraryPrint?: Record<string, string>
  /** The extensions as the agent last attached with them, from `SessionMcp.extensionPrint`. */
  extensionPrint?: string
  /** The extensions the user was told of and chose not to restart for. */
  restartHintDismissed?: string
  /** A restart the user asked for, from the request until the agent is back or it failed. */
  restart: PendingRestart | null
  /** The last restart's line, while the tools it is to count are not all known. */
  restartLine?: { id: string; before: ToolNames } | null
  saved: boolean
  thread: ThreadState
  seq: number
  queue: Patch[]
  timer: ReturnType<typeof setTimeout> | null
  timerMode: 'normal' | 'stream' | null
  lastFlushAt: number
  counter: number
  scope: TurnScope
  replaying: boolean
  /**
   * True while an external-sync replay runs over an already-cached thread: suppresses
   * `status: 'starting'` and buffers `[thread.reset, ...]` patches until replay settles so
   * watchers render the updated thread atomically without flashing an empty skeleton.
   */
  silentReplay: boolean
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
  /** Each blocking macOS file access request waiting on the user: its entry, by request id. */
  fileAccessRequests: Map<number, string>
  /** The step the agent asked the user to do on its page, and the first answer a client gave. */
  ask: {
    entryId: string
    answer: { outcome: ControlOutcome; device: FromDevice | null } | null
  } | null
  /** Who answered the latest control asks, by entry id: a device, or null for a window. */
  asksAnswered: Map<string, FromDevice | null>
  /** When each request that waits began to, by the id `waitingIds` gives it. */
  waitingSince: Map<string, number>
  /** The tool calls its thread runs now, for the summary's activity. */
  activity: ToolActivity
  /** Who sent the latest turn: a window's or a device's port, and the device it serves. */
  sender: TurnSender | null
  /** Last interactive turn sender preserved across internal turns (`portId === null`) for browser routing. */
  lastBrowserSender: TurnSender | null
  /** The desktop app its starter's browser was in, for a session nobody at a desktop app wrote to. */
  followedBrowser: TurnSender | null
  failure: Failure | null
  /** The user, or the agent having no such session, settled that the next attach opens a new one. */
  startOver?: boolean
  /** The sign-in notices it shows, settled once the agent reports it is signed in. */
  signInNotices: string[]
  unread: boolean
  /** The current error was in front of the user, so the row no longer marks it. */
  errorSeen: boolean
  connection: AgentConnection | null
  /** Agent id that owns `connection` while attached, preventing cross-agent connection reuse. */
  connectionAgentId: AgentId | null
  /** Active per-process token lease held against the local protocol bridge, when converted. */
  bridgeLease: SessionBridgeLease | null
  /** Unsubscribe handle for unavoidable bridge origin changes on `bridgeLease`. */
  bridgeOriginUnsub: (() => void) | null
  /** Last bridge lease token attached to this session, kept for post-exit conversion error lookup. */
  lastBridgeToken: string | null
  target: SessionTarget
  opening: Promise<void> | null
  /** `session/resume` for a session brought back from its stored thread, shared by its callers. */
  attaching: Promise<AgentConnection> | null
  /** Aborts an in-flight `attachStored` when the turn is cancelled or the session closes. */
  attachAbort: AbortController | null
  /** Teardown of a stale or unresponsive connection that the next attach waits on. */
  detaching: Promise<void> | null
  /** Exclusive token held across an agent or provider handoff until the next turn starts. */
  handoff: symbol | null
  /** Monotonic lifecycle generation bumped on handoff and close to invalidate stale awaits. */
  handoffGeneration: number
  /** Monotonic history generation bumped on rewind, put-back, branch switch, takeover, and undo. */
  historyGeneration: number
  /** Set while the session's tree closes, so no late update brings a child back. */
  closing: boolean
  /** Set while a native branch switch is in progress for this session. */
  switchingBranch?: boolean
  /** Permission rank ceiling carried from a pre-send at-limit switch on `sessions.create`. */
  createMaxRank?: ModeRank | null
  /** Set as it is deleted, or its project removed, so a start it interrupts fails `not_found`. */
  removing: boolean
  /** Each entry's position in the stored thread, which pages are read by. */
  positions: Map<string, number>
  /**
   * The position from which `thread.order` holds every entry; 0 when it holds the whole thread.
   * Before it, the agent, thought and tool entries stay in the store (`positions` still names
   * them), and the rest stays here.
   */
  windowFrom: number
  /** Reading back what the window left in the store, for what needs the whole thread. */
  wholeLoading: Promise<void> | null
  /** Until when memory keeps the whole thread it read back, for the work that read it. */
  wholeUntil: number
  /** Patches for entries the window left in the store, held while each is read back. */
  lateLoads: Map<string, Patch[]>
  nextPos: number
  /** The entries before this position came from the store or a replay, not from work seen live. */
  historyTo: number
  /** Entries changed since the last checkpoint. */
  dirty: Set<string>
  /** The stored part of the session view, or the head, changed since the last checkpoint. */
  sessionDirty: boolean
  /**
   * The next checkpoint replaces the stored thread: after a replay, or a write that conflicted or
   * replaced it. Only a thread memory holds whole is written so (`holdsWholeThread`).
   */
  rewrite: boolean
  /** Checkpoints sent to the thread store, which the writes that fail compare. */
  writes: number
  /** 当前仍在 writer worker 执行中的 checkpoint 写入计数，用于对非 final 落盘做单飞背压合并。 */
  inFlightWrites: number
  /** 在途写入期间累积了新脏数据，待当前写入结束后立即合并补写一次。 */
  checkpointPending: boolean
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
  /** Started empty because no stored thread was readable; never overwrite non-empty stored rows. */
  unloadedStored?: boolean
  /** A read error or write conflict happened while unloaded; retry reading and merging before writing. */
  unloadedStoredRetry?: boolean
  /** A recovery retry was deferred while the session was busy and should run as soon as it is idle. */
  unloadedRecoveryDeferred?: boolean
  /** An async recovery read of the stored thread is currently in flight. */
  unloadedRecovering?: boolean
  /** In-flight recovery retry promise so closeOne can wait before its final recovery check. */
  unloadedRecoveryPromise?: Promise<void> | null
  /** The first write carrying `expectEmpty` is currently in flight; later writes wait for its result. */
  expectEmptyInFlight?: boolean
  /** A deferred checkpoint waiting on an in-flight write was requested as final. */
  checkpointPendingFinal?: boolean
  /** A deferred checkpoint waiting on an in-flight write was requested after shutdown. */
  checkpointPendingAfterShutdown?: boolean
  /** Whether the session already surfaced the thread-not-saved error notice. */
  saveBlockedNoticed?: boolean
  /** Entry id of the transient thread-not-saved notice, omitted once saving recovers. */
  saveBlockedNoticeId?: string | null
  /** A replay resolved with zero entries, so an empty snapshot is not cached until entries arrive. */
  emptyReplay: boolean
  /** Bytes of sent attachments and live patch images for the next checkpoint, by hash. */
  blobs: Map<string, StoredBlob>
  /** Blobs currently being persisted by in-flight checkpoints, kept readable until write commits. */
  inFlightBlobs: Map<number, ReadonlyMap<string, StoredBlob>>
  /** The entries the host keeps while a replay rebuilds the thread, which the agent does not send. */
  keeper: ReplayKeeper | null
  /** 宿主 MCP 刚执行完的工作流卡片工具结果队列，供 ACP 省略输出时按序补齐卡片元数据。 */
  pendingWorkflowResults: {
    tool: WorkflowCardTool
    text: string
    structured?: Record<string, unknown>
  }[]
  /** 重放前已缓存的工作流卡片工具输出，避免 `session/load` 重放省略输出导致卡片元数据丢失。 */
  replayWorkflowResults: Map<
    string,
    { content: ToolEntry['content']; structured?: Record<string, unknown> }
  > | null
  /** Linked plan step session ids snapshotted before a replay reset so step-to-child links survive replay. */
  replayPlanItems: PlanItem[] | null
  /** Compaction trigger/summary metadata snapshotted by user-turn index before a replay reset. */
  replayCompactions: { turn: number; trigger?: CompactionTrigger; summary: string }[] | null
  /** Count of non-shown user entries seen so far during the active replay. */
  replayUserTurns: number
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
    /** The user's own message (typed or from a paired device), so its turn is a user turn. */
    user?: true
    portId?: string
  } | null
  /** A first message that waits for its worktree's preparation, which sends it. */
  heldFirst: Live['first']
  /** Optional cancellation signal for non-interactive routine startup before its first prompt. */
  startSignal?: AbortSignal
  /** Ref-counted hold keeping a session alive between opening/preparation and prompt submission. */
  promptSubmitHolds: number
  /** Who queued each waiting prompt, by item id; apart from the queue, which every client sees. */
  queuedBy: Map<string, string>
  /** Client UI language (BCP 47 tag) of each waiting prompt, by item id. */
  queuedLanguages: Map<string, string>
  /**
   * Lifecycle callbacks and due-checks for waiting prompts Kettu queued itself (such as workflow
   * round handoffs or step reminders), keyed by queued item id.
   */
  kettuQueued: Map<string, KettuQueuedMeta>
  /** In-flight steering attempts keyed by queued item id to coordinate removal and delivery. */
  steeringInFlight: Map<
    string,
    {
      item: QueuedPrompt
      phase: 'preparing' | 'sending'
      cancelled: boolean
      promise: Promise<SteerOutcome>
    }
  >
  /** Active interruptible waits (such as clock.sleep or Claude's Sleep) in the running turn. */
  interruptibleWaits: Set<string>
  /** Prevents concurrent interruptible-wait wakeups on the same session. */
  wakingInterruptible: boolean
  /** The last turn began with the user's own message, which owes no step report. */
  userTurn: boolean
  /** The last turn arrived from an external channel (Telegram/Slack/Feishu/etc., DM or group). */
  channelTurn: boolean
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
  /** Option ids explicitly provided by the caller on `sessions.create` (not from remembered defaults). */
  explicitStartKeys?: Set<string>
  /** Whether an external config file change was observed right before this session started. */
  externalConfigChanged?: boolean
  /** Categories explicitly configured by a Bot so external folder default changes never strip them. */
  explicitStartCategories?: Set<ConfigOption['category']>
  /** Option ids in `startValues` that came from defaults/inheritance and must not be remembered. */
  skipRememberKeys?: Set<string>
  /** Whether start-option application should restore per-model remembered reasoning effort when unset. */
  applyRememberedEffort?: boolean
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
  /** What runs on after its turn as its last summary said. */
  stillShown: StillRunning | null
  /** 计划进度缓存是否已失效，仅在计划条目变更、重放或截断时置脏。 */
  planProgressDirty: boolean
  /** 缓存的最近一次计划进度，避免每次组装 summary 倒扫整条会话线程。 */
  cachedPlanProgress: PlanProgress | null
  /** Jobs the agent scheduled to wake the session later, such as cron and /loop wakeups. */
  scheduled: number
  /** Those of them that repeat, for an agent that tells them apart. */
  scheduledRecurring: number
  /** Why it last kept its agent while idle, so a change of reason is logged once. */
  held: string | null
  /** The agent runs a turn of its own, which shows as the session's once no other turn runs. */
  agentTurn: boolean
  /** Prevents concurrent auto-steering while the session is waiting on background work. */
  autoSteering: boolean
  /** Set while it is a prepared session, not yet in the index. */
  prepared: Prepared | null
  /** A run's session: the mode it must start in, its scope, extra read roots, and its first turn's course. */
  routineMode: string | null
  routineScope: PermissionScope | null
  routineReadRoots: readonly string[]
  routineTurnStarted: boolean
  routineTurnEnded: boolean
  /** True once a human user takes over a routine session after turn 1 (prompt or mode switch). */
  routineUserTakenOver: boolean
  /** Set while a Bot's message runs in this user session under `routineScope`, cleared at its end. */
  botTurn: boolean
  /** What that turn's hold on the session put aside: the scope it had, and how to let go. */
  heldScope?: { before: PermissionScope | null; scope: PermissionScope | null; release(): void }
  /** The session's mode being set for such a turn; the owner's own message waits for it. */
  lowering?: Promise<boolean>
  /** Someone outside's turn, or the background work it left: what it runs at, and what to put back. */
  outsideTurn: OutsideTurn | null
  /** A session another session's agent or a workflow started: what its mode is held to. */
  startedMode: StartedModeHold | null
  /** Task-level permission policy handed to a workflow step session, if any. */
  taskPermission: TaskPermissionPolicy | null
  /** Optional relative file/folder allowlist constraining edits in a workflow step session. */
  stepAllowedPaths?: readonly string[]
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
  /** True when this session's current `agy acp` subprocess had an empty/poisoned model table. */
  agyPoisonedProcess: boolean
  /** Agent ID for which this live session already emitted the silent Antigravity MCP-block notice. */
  agyMcpNoticeAgentId: AgentId | null
  /** The MCP problems the thread already has a notice of. */
  mcpNoticed: Set<string>
  /** The MCP problems the agent was told of, by the turn whose prompt told it. */
  mcpTold: Map<string, string>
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
  /** Post-turn threshold auto-compact eligibility and anti-loop state for Antigravity. */
  agyAutoCompact: AgyAutoCompactState
  /** Currently active Kettu-initiated background `/compact` run, if any. */
  proactiveCompact: ProactiveCompactRun | null
  /** Number of background `/compact` promises still running (including timed-out aborts). */
  backgroundCompactInFlight: number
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
  /** Pending agent-requested archive once this running turn ends cleanly. */
  archiveAfterTurn: { byAgent: string; inboxItemId?: string; turnId?: string } | null
  /** Send now stopped the running turn, so the queue's first prompt goes when the turn ends. */
  sendNext: boolean
  /** Urgent inter-session `send_message(..., now: true)` stopped the turn and goes first next. */
  sendNextInterSession: boolean
  /** Queued item id currently preempting a running workflow step to stop it immediately. */
  stepStopItemId?: string | null
  /** True while `endTurn` is handing off a `sendNext` cancel directly into the queued follow-up turn. */
  handoffSendNext?: boolean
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
  /**
   * The position the next checkpoint drops the stored thread from, as an edit cut it there or a
   * failed write is written again from there (`rewriteFrom`).
   */
  cutAt: number | null
  /** The cut of the agent's own session for an edit, while it runs. */
  rewinding: Promise<void> | null
  /** Queued model switch while a turn is running (applied after the turn finishes). */
  pendingModelSwitch: {
    optionId: string
    value: string
    remember: boolean
    /** Original `thought_level` option captured before overlaying the pending model's levels. */
    baseThoughtLevel?: ConfigOption | null
    /** Optional effort choice queued while a model switch is pending on the running turn. */
    effort?: { optionId: string; value: string; remember: boolean }
  } | null
  /** 运行中预约的模型服务商切换（当前回合结束后、出队执行下一条排队消息前生效）。 */
  pendingProviderSwitch: PendingSessionProvider | null
  /** 回合结束后正在异步应用预约模型/服务商切换的 Promise，防止新发送或出队抢跑。 */
  applyingPendingSwitch: Promise<void> | null
  /** Whether Claude Code project hooks were explicitly skipped during this live session's attach. */
  skippedClaudeHooks: boolean
  /** True once the attached connection has emitted a live `commands` update for this session. */
  commandsObserved: boolean
  /** Skill/library generation captured when this session attached its commands. */
  commandsGeneration: number
  /** Finished provider turn id awaiting a deferred native sample once this session returns to view. */
  unreadSuggestTurnId: string | null
  /** Latest Codex model confirmed by a completed turn or resumed thread on this live session. */
  codexLastCompletedModel: string | null
  /** Cached file-based harness auto-compact policy loaded when this session attached. */
  autoCompactPolicy?: AutoCompactPolicy | null
}

export interface KettuQueuedMeta {
  due?: () => boolean
  wakeInterruptible?: boolean
  beforeDelivery?: () => Promise<void>
  onDelivered?: () => void
  onDropped?: () => void
}

/** What an attach hands on of what the session's folder declares. */
export interface ProjectState {
  servers: FolderServer[]
  trusted: boolean
  declared: string[]
}

/** What a card for a folder asks about: servers by digest, and one harness's settings. */
export interface ProjectAsk {
  servers: FolderServer[]
  settings: FolderSettings | null
  files: string[]
  /** The servers the harness runs itself once the folder's settings may apply. */
  selfRun?: string[]
}

/** 单条 Bot 目标授权卡片的活跃等待者，按 `(sessionId, entryId)` 隔离以避免跨会话冲突并统一管理超时句柄。 */
export interface BotTargetWait {
  readonly sessionId: string
  readonly entryId: string
  readonly botId: string
  readonly expiresAt: number
  readonly timer: ReturnType<typeof setTimeout>
  readonly resolve: (answer: BotTargetAccessAnswer) => void
}

/** Notes when each of `ids` began to wait, and forgets the requests that no longer do. */
export function stampWaiting(live: Live, ids: readonly string[], now: number): void {
  const current = new Set(ids)
  for (const id of live.waitingSince.keys()) if (!current.has(id)) live.waitingSince.delete(id)
  for (const id of ids) if (!live.waitingSince.has(id)) live.waitingSince.set(id, now)
}

/** A first use of an app that waits for the user, and the first answer a window or device gave. */
export interface AppRequest {
  sessionId: string
  entryId: string
  answer: { decision: ComputerAppDecision; device: FromDevice | null } | null
  /** Linked card mirrored into a Bot's main conversation when escalated from `bot_work`. */
  mirrored?: { sessionId: string; entryId: string }
}

/** A new origin that waits for the user, and the first answer a window or device gave it. */
export interface OriginRequest {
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

/** The id of the entry a patch is for, when the window left that entry in the store. */
export function leftEntryOf(live: Live, patch: Patch): string | null {
  const id =
    patch.op === 'entry.add'
      ? patch.entry.id
      : patch.op === 'entry.update' ||
          patch.op === 'entry.appendText' ||
          patch.op === 'entry.appendOutput'
        ? patch.id
        : null
  if (id === null || id in live.thread.byId) return null
  // An entry put back after an edit has its position before it is added again.
  const pos = live.positions.get(id)
  return pos !== undefined && pos < live.windowFrom ? id : null
}

export interface HeldUnqueuedPrompt {
  item: QueuedPrompt
  index: number
  beforeId: string | null
  afterId: string | null
  queuedBy?: string
  queuedLanguage?: string
  kettuMeta?: KettuQueuedMeta
  /** When false (edit-in-composer hold), discarding never releases host attachment records. */
  releaseAttachments: boolean
  expiresAt: number
  timer: ReturnType<typeof setTimeout> | null
  restoring?: Promise<{ restored: boolean }>
  discarded?: boolean
}

export type FinishedTool = ToolEntry & { status: 'completed' | 'failed' }

/** What an import settles before it waits its turn: where the session comes from and who runs it. */
export interface ResolvedImport {
  targetAgentId: AgentId
  sourceHarnessId: HarnessId
  source: ImportSource
  switchingAgent: boolean
  candidate: CachedDiscoveryEntry | null
  remoteResumeId: string
}

/** Whether a session in this status takes a prompt: an attached one that is free, or one to attach. */
/** Each server's tools by its id; null for one whose tools are not known. */
export type ToolNames = ReadonlyMap<string, readonly string[] | null>

/** 预建会话缓存键：智能体、目录、父会话以及生效的服务商、模型与官方隔离标志。 */
export function preparedKey(params: PrepareParams): string {
  return JSON.stringify([
    params.agentId,
    params.projectPath,
    params.projectOwner ?? null,
    params.parentId ?? null,
    params.provider?.providerId ?? null,
    params.provider?.model?.trim() || null,
    params.explicitOfficial === true,
  ])
}

/** Cache key for a prepared Bot blank-chat session; strictly scoped per Bot, chat, workspace, and launch config. */
export function botPreparedKey(params: {
  botId: string
  chatId: string | null
  agentId: AgentId
  workspaceDir: string
  platform: NodeJS.Platform
  outside: boolean
  autoTitle: boolean
  level: BotGrantLevel
  botModeChosen: boolean
  provider: SessionProviderView | null
  explicitOfficial: boolean
  fullAccess: boolean
}): string {
  return JSON.stringify([
    'bot_main',
    params.botId,
    params.chatId,
    params.agentId,
    pathKey(params.workspaceDir, params.platform),
    params.outside,
    params.autoTitle,
    params.level,
    params.botModeChosen,
    params.provider?.providerId ?? null,
    params.provider?.model?.trim() || null,
    params.explicitOfficial,
    params.fullAccess,
  ])
}
